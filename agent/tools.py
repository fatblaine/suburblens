import os
import re
from typing import Annotated
import httpx
from langchain_core.tools import tool
from dotenv import load_dotenv
from pydantic import Field, StringConstraints
from suburb_metrics import METRICS, crime_data
from suburb_comparison import ComparisonMetric, ComparisonSuburb, compare_profiles

# tools is imported (via graph) BEFORE server/graph call load_dotenv(), so load
# .env here too — otherwise BASE resolves to the default before .env is read and
# the agent silently hits the wrong port ("connection issue"). load_dotenv is
# idempotent, so calling it again in the other modules is harmless.
load_dotenv()

BASE = os.environ.get("SUBURBLENS_API_BASE", "http://localhost:5000")

# One shared client = connection pooling + a sane default timeout
_client = httpx.AsyncClient(
    base_url=BASE, timeout=10.0, limits=httpx.Limits(max_connections=32, max_keepalive_connections=16),
)


async def _get(path: str, **params) -> dict | list:
    """GET a SuburbLens endpoint, returning data or a structured error.
    Never raises — the agent reads the error and decides what to do next."""
    try:
        r = await _client.get(path, params=params or None)
        r.raise_for_status()
        result = r.json()
        if isinstance(result, (dict, list)):
            return result
        return {"error": "invalid_response", "message": "The data service returned an unexpected response."}
    except httpx.HTTPStatusError as e:
        if e.response.status_code == 404:
            return {"error": "not_found",
                    "message": f"No data found for {path}. "
                    "Check the salCode is correct (call search_suburb first)."}
        return {"error": "http_error",
                "message": f"API returned {e.response.status_code} for {path}."}
    except httpx.TimeoutException:
        return {"error": "timeout",
                "message": f"Request to {path} timed out. The data service may be slow."}
    except httpx.RequestError:
        return {"error": "connection_error",
                "message": "Could not reach the data service."}
    except ValueError:
        return {"error": "invalid_response", "message": "The data service returned an unexpected response."}


async def _profile(metric: str, sal_code: str) -> dict:
    if not re.fullmatch(r"[12][0-9]{4}", sal_code):
        return {"error": "invalid_suburb", "message": "Resolve the suburb name before looking up its data."}
    result = await _get(METRICS[metric]["endpoint"].format(salCode=sal_code))
    if not isinstance(result, dict):
        return {"error": "invalid_response", "message": "The data service returned an unexpected profile."}
    return crime_data(result) if metric == "crime" else result


@tool
async def search_suburb(name: str) -> list[dict] | dict:
    """Search for Australian suburbs by name. Returns salCode, salName, stateName.
    Use this before fetching data for one suburb. For a comparison, use compare_suburbs."""
    return await _get("/api/suburbs/search", q=name)


@tool
async def get_tenure(sal_code: str) -> dict:
    """Get tenure trends (owned/mortgage/rented) for a suburb across 2011/2016/2021.
    Also returns the SuburbLens Index (SuburbLens Custom metric for housing tenure change)."""
    return await _profile("tenure", sal_code)


@tool
async def get_education(sal_code: str) -> dict:
    """Get education qualification distribution for a suburb across 2011/2016/2021.
    Includes university-qualified rate and other qualification levels."""
    return await _profile("education", sal_code)


@tool
async def get_language(sal_code: str) -> dict:
    """Get languages spoken at home distribution for a suburb across census years."""
    return await _profile("language", sal_code)


@tool
async def get_birthcountry(sal_code: str) -> dict:
    """Get country of birth distribution for a suburb across census years."""
    return await _profile("birthcountry", sal_code)


@tool
async def get_nearby(sal_code: str, limit: int = 5) -> dict:
    """Get suburbs within 20km of the given suburb."""
    return await _get(f"/api/suburbs/{sal_code}/nearby", limit=limit)


@tool
async def get_distances(sal_code: str) -> dict:
    """Get STRAIGHT-LINE (great-circle) distances from a suburb to key points of
    interest — the city CBD and major universities. Available for both Sydney and
    Melbourne suburbs. Returns `distances`: a list of {name, shortName, category
    ("cbd" or "university"), distanceMeters}. distanceMeters is a straight-line
    "as the crow flies" distance in metres, NOT travel time or road distance — say
    it in km and make clear it is not a commute duration. A 404 not_found error
    means the suburb is out of scope."""
    return await _profile("distances", sal_code)


@tool
async def get_housing_mix(sal_code: str) -> dict:
    """Get the 2021 Census dwelling-structure (housing mix) snapshot for a suburb,
    i.e. the unit-to-house makeup. Under `housing`: separateHouses,
    semiDetachedTownhouses, apartments, otherDwellings,
    totalOccupiedPrivateDwellings, apartmentSharePct, townhouseSharePct, and
    attachedDwellingsPer100Houses — the headline "unit-to-house" ratio (attached
    dwellings, i.e. townhouses + apartments, per 100 separate houses). Compare it
    to cityMedianAttachedDwellingsPer100Houses (the Greater Sydney / Greater
    Melbourne benchmark): well above the median = apartment/townhouse-heavy, well
    below = dominated by separate houses. A 404 not_found error means the suburb is
    out of scope."""
    return await _profile("housing_mix", sal_code)


@tool
async def get_crime(sal_code: str) -> dict:
    """Get recorded criminal incidents for a Greater Sydney or Greater Melbourne suburb.
    Returns yearly counts by offence category and the latest published value per
    100,000 residents. Use residentRateBenchmark for the rate percentile and
    benchmark for incident counts. If the rate is unavailable, use the count
    and residentRateUnavailableReason. Compare rates within the same city and
    year. NSW and Victoria use different counting rules."""
    return await _profile("crime", sal_code)


@tool
async def get_density(sal_code: str) -> dict:
    """Get population density for a suburb, computed directly on the SAL boundary
    (not a primary-SA2 proxy). Returns persons per km² plus a within-city
    percentile benchmark (percentileRank 0-1 = share of Sydney/Melbourne suburbs
    this one is denser than) so you can say whether it is crowded or spacious
    relative to the rest of the city. A 404 not_found error means the suburb is
    out of scope."""
    return await _profile("density", sal_code)


@tool
async def get_amenities(sal_code: str) -> dict:
    """Get local amenity counts for a suburb: how many places to eat and drink
    (food), bars/pubs/nightclubs (nightlife) and supermarkets/convenience stores
    (grocery) sit inside the suburb boundary. OpenStreetMap coverage can be
    incomplete, including when no locations are mapped. benchmark.percentileRank
    compares amenities per km² within the same city. Counts do not show walking
    routes, opening hours or proximity to a particular home."""
    return await _profile("amenities", sal_code)


@tool
async def compare_suburbs(
    suburbs: Annotated[list[ComparisonSuburb], Field(min_length=2, max_length=4)],
    metrics: Annotated[list[ComparisonMetric], Field(min_length=1, max_length=5)],
    language: Annotated[str, StringConstraints(strip_whitespace=True, max_length=80)] | None = None,
    birth_country: Annotated[str, StringConstraints(strip_whitespace=True, max_length=80)] | None = None,
    destination: Annotated[str, StringConstraints(strip_whitespace=True, max_length=100)] | None = None,
) -> dict:
    """Compare 2–4 named suburbs in the user's order across up to five metrics.
    Resolves names and fetches data in one step. Pass the suburb name alone in
    name and supply NSW or VIC in state when known. Use
    English census labels for language/birth_country and a campus name, short
    name (e.g. USYD), or CBD for destination. Ask about unresolved locations
    before comparing. Missing values are unknown."""
    return await compare_profiles(
        _get, _profile, suburbs, metrics, {"language": language, "birthcountry": birth_country}, destination,
    )


@tool
async def rank_suburbs(
    city: str | None = None,               # "sydney" | "melbourne"
    # mandarin|cantonese|chinese|vietnamese|hindi|punjabi|arabic|korean|tamil|nepali|italian|greek|spanish
    language: str | None = None,
    min_language_pct: float | None = None,  # applies to the chosen language
    # china|india|vietnam|philippines|uk|southKorea|nepal
    born_country: str | None = None,
    min_born_pct: float | None = None,
    min_university_pct: float | None = None,
    trend: str | None = None,              # "ownership" | "rental" | "stable"
    max_rented_share_pct: float | None = None,
    # "universityPct"|"languagePct"|"residencyShiftIndex"|"population"
    sort_by: str | None = None,
    limit: int = 8,
) -> dict:
    """Find and RANK Sydney/Melbourne suburbs matching demographic criteria, for
    when the user describes what they WANT but does NOT name a specific suburb
    (e.g. "find a suburb with a big Vietnamese community and lots of uni grads,
    family-owned not investor"). Pick language / born_country from the lists above
    to match ANY community, not just one. All percentages are 2021 census;
    rentedShare is the share of renters, NOT a rent price. Returns {count,
    results:[...]} with each suburb's numbers so you can quote them. If count is 0,
    drop the least important filter and call again."""
    params = {k: v for k, v in {
        "city": city,
        "language": language,
        "minLanguagePct": min_language_pct,
        "bornCountry": born_country,
        "minBornPct": min_born_pct,
        "minUniversityPct": min_university_pct,
        "trend": trend,
        "maxRentedSharePct": max_rented_share_pct,
        "sortBy": sort_by,
        "limit": limit,
    }.items() if v is not None}
    return await _get("/api/suburbs/rank", **params)


tools = [search_suburb, get_tenure, get_education,
         get_language, get_birthcountry, get_nearby, get_distances,
         get_housing_mix, get_crime, get_density, get_amenities, rank_suburbs, compare_suburbs]
