"""Resolve suburb names and fetch bounded, compact comparison results."""

import asyncio
import re
from typing import Annotated, Literal

from pydantic import BaseModel, StringConstraints


class ComparisonSuburb(BaseModel):
    name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=2, max_length=100)]
    state: Literal["NSW", "VIC"] | None = None


ComparisonMetric = Literal[
    "tenure", "education", "language", "birthcountry", "housing_mix", "crime", "density", "amenities", "distances"
]

STATE_NAMES = {"NSW": "New South Wales", "VIC": "Victoria"}
STATE_CODES = {label.casefold(): code for code, name in STATE_NAMES.items() for label in (code, name)}
STATE_CITIES = {"NSW": "greater sydney", "VIC": "greater melbourne"}
STATE_LABEL = r"NSW|VIC\.?|New South Wales|Victoria"
QUALIFIED_SUBURB = re.compile(
    rf"(?P<name>.+?)(?:\s*\(\s*(?P<parenthesized>{STATE_LABEL})\s*\)|[\s,]+(?P<suffix>{STATE_LABEL}))"
    r"(?:\s*[-–—,]\s*(?P<city>Greater Sydney|Greater Melbourne))?",
    re.IGNORECASE,
)
OFFICIAL_SUBURB = re.compile(
    r"(?P<name>.+?)\s*\((?:(?P<area>[^()]+?)\s+-\s+)?(?:nsw|vic\.?)\)",
)
SA2_FIELDS = ("sa2Code", "sa2Name")


def _fields(data, *keys):
    return {key: data[key] for key in keys if key in data}


def _location(row):
    return _fields(row, "salName", "stateName", "gccsaName")


def _in_state(query, candidates):
    if not query.state:
        return candidates
    return [row for row in candidates if row.get("stateName") in (query.state, STATE_NAMES[query.state])]


def _normalize_suburb(query: ComparisonSuburb) -> ComparisonSuburb:
    match = QUALIFIED_SUBURB.fullmatch(query.name)
    if not match:
        return query
    name = match["name"].strip()
    state = STATE_CODES[(match["parenthesized"] or match["suffix"]).casefold().rstrip(".")]
    city = match["city"]
    if len(name) < 2 or (query.state and query.state != state) or (city and city.casefold() != STATE_CITIES[state]):
        return query
    return query.model_copy(update={"name": name, "state": state})


def _exact_matches(name, candidates):
    requested = name.casefold()
    matches = []
    for row in candidates:
        label = row["salName"].casefold()
        official = OFFICIAL_SUBURB.fullmatch(label)
        names = {label}
        if official:
            base = official["name"]
            names.add(base)
            if area := official["area"]:
                names.add(f"{base} ({area})")
        if requested in names:
            matches.append(row)
    return matches


def _compact_crime(profile):
    latest = max(profile["periods"], key=lambda period: period["yearEnding"])
    rate = profile["residentRate"]
    result = {
        "yearEnding": latest["yearEnding"],
        "totalIncidents": latest["total"],
        "annualIncidentTotals": {period["yearEnding"]: period["total"] for period in profile["periods"]},
        "countPercentile": (profile.get("benchmark") or {}).get("percentileRank"),
    }
    if rate is None:
        result["rateUnavailable"] = profile["residentRateUnavailableReason"]
    else:
        result.update(_fields(rate, "incidentsPer100k", "populationDate"))
        result["ratePercentile"] = (profile.get("residentRateBenchmark") or {}).get("percentileRank")
    return result


def _compact_census(metric, profile, category):
    result = _fields(profile, *SA2_FIELDS)
    group, label = ("languages", "language") if metric == "language" else ("countries", "country")
    for year in ("y2021", "y2016", "y2011"):
        data = profile.get(year)
        if not data:
            continue
        if metric == "education":
            result[year] = data.get("universityPct")
        elif category:
            result[year] = next(
                (item for item in data[group] if item[label].casefold() == category.casefold()), None,
            )
        elif year == "y2021":
            numbered = [item for item in data[group] if item["pct"] is not None]
            result[year] = sorted(numbered, key=lambda item: item["pct"], reverse=True)[:3]
    return result


def _compact_distances(profile, destination):
    distances = profile["distances"]
    if destination:
        target = destination.casefold()
        exact = [poi for poi in distances if target in {
            (poi.get(field) or "").casefold() for field in ("name", "shortName", "code")
        } or (target == "cbd" and poi["category"] == "cbd")]
        distances = exact or [poi for poi in distances if target in poi["name"].casefold()]
    return {"distances": [_fields(poi, "name", "category", "distanceMeters") for poi in distances[:4]]}


def _compact_profile(metric, profile, category, destination):
    if "error" in profile:
        return {"unavailable": profile["error"]}
    if metric == "crime":
        return _compact_crime(profile)
    if metric == "tenure":
        return {
            **_fields(profile, *SA2_FIELDS, "residencyShiftIndex"),
            "tenure": _fields(profile["tenure"], "rent", "outright", "mortgage"),
        }
    if metric in ("education", "language", "birthcountry"):
        return _compact_census(metric, profile, category)
    if metric == "distances":
        return _compact_distances(profile, destination)
    if metric == "housing_mix":
        return {
            "censusYear": profile["censusYear"],
            **_fields(profile["housing"], "separateHouses", "totalOccupiedPrivateDwellings",
                      "apartmentSharePct", "townhouseSharePct", "attachedDwellingsPer100Houses",
                      "cityMedianAttachedDwellingsPer100Houses"),
        }
    return {
        **_fields(profile, "censusYear", "personsPerSqkm", "counts", "totalPerSqkm"),
        "percentileRank": (profile.get("benchmark") or {}).get("percentileRank"),
    }


async def compare_profiles(get, get_profile, suburbs, metrics, categories, destination):
    suburbs = [_normalize_suburb(suburb) for suburb in suburbs]
    matches = await get("/api/suburbs/search/batch", names=[suburb.name for suburb in suburbs])
    if not isinstance(matches, list):
        return {"error": "search_unavailable", "message": "Suburb search is temporarily unavailable."}

    lookup_slots = asyncio.Semaphore(6)

    async def resolve(query):
        exact = _exact_matches(query.name, _in_state(query, matches))
        candidates = exact
        if not exact:
            async with lookup_slots:
                suggestions = await get("/api/suburbs/search", q=query.name)
            if not isinstance(suggestions, list):
                return None, {"requested": query.name, "searchUnavailable": True}
            candidates = _in_state(query, suggestions)
            exact = _exact_matches(query.name, candidates)
        if len(exact) == 1:
            return exact[0], None
        return None, {"requested": query.name, "candidates": [_location(row) for row in (exact or candidates)[:4]]}

    resolutions = await asyncio.gather(*(resolve(suburb) for suburb in suburbs))
    clarification = [issue for _, issue in resolutions if issue]
    if clarification:
        return {"clarifySuburbs": clarification}
    resolved = [row for row, _ in resolutions]
    codes = [row["salCode"] for row in resolved]
    if len(set(codes)) != len(codes):
        return {"error": "duplicate_suburb", "message": "Choose distinct suburbs to compare."}

    async def fetch_metric(metric, code):
        async with lookup_slots:
            return await get_profile(metric, code)

    async def fetch_tenure():
        batch = await get("/api/suburbs/tenure/batch", salCodes=codes)
        if isinstance(batch, list):
            available = {row["salCode"]: row for row in batch}
            return [available.get(code, {"error": "not_found"}) for code in codes]
        return await asyncio.gather(*(fetch_metric("tenure", code) for code in codes))

    metrics = list(dict.fromkeys(metrics))
    results = await asyncio.gather(*(
        fetch_tenure() if metric == "tenure" else asyncio.gather(*(fetch_metric(metric, code) for code in codes))
        for metric in metrics
    ))
    return {"suburbs": [
        {
            **_location(row),
            "metrics": {
                metric: _compact_profile(metric, profiles[index], categories.get(metric), destination)
                for metric, profiles in zip(metrics, results)
            },
        }
        for index, row in enumerate(resolved)
    ]}
