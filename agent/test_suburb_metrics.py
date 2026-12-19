import asyncio
import re
from pathlib import Path
from typing import get_args
from unittest.mock import AsyncMock

import pytest

from suburb_comparison import ComparisonMetric
from suburb_metrics import METRICS, crime_data
import tools as suburb_tools


@pytest.mark.parametrize("rate,reason", [
    (None, "No resident rate is available"),
    ({"yearEnding": 2025, "incidentsPer100k": 15}, "No resident rate is available"),
    ({"yearEnding": 2026, "incidentsPer100k": None, "status": "below_population_threshold"}, "below 2,000"),
    ({"yearEnding": 2026, "incidentsPer100k": None, "status": "review_required"}, "under review"),
    ({"yearEnding": 2026, "incidentsPer100k": None, "status": "missing_population"}, "no population estimate"),
    ({"yearEnding": 2026, "incidentsPer100k": None, "status": "population_period_unavailable"}, "reporting period"),
])
def test_crime_total_fallback_handles_old_responses_and_never_reuses_rate_ranking(rate, reason):
    response = {
        "periods": [{"yearEnding": 2025, "total": 3}, {"yearEnding": 2026, "total": 0}],
        "benchmark": {"percentileRank": 0.1},
        "residentRateBenchmark": {"percentileRank": 0.9},
        **({"residentRate": rate} if rate else {}),
    }

    result = crime_data(response)

    assert result["periods"][-1]["total"] == 0
    assert result["benchmark"]["percentileRank"] == 0.1
    assert result["residentRate"] is None
    assert result["residentRateBenchmark"] is None
    assert reason in result["residentRateUnavailableReason"]


def test_published_zero_rate_and_missing_rate_benchmark_are_distinct():
    record = {"yearEnding": 2026, "incidentsPer100k": 0, "populationDate": "2025-06-30"}
    response = crime_data({"periods": [{"yearEnding": 2026, "total": 0}], "residentRate": record})
    assert response["residentRate"] == record
    assert response["residentRateBenchmark"] is None
    assert response["residentRateUnavailableReason"] is None
    assert crime_data({"periods": []})["error"] == "not_found"


def test_suburb_api_routes_have_an_ai_integration_decision():
    api = Path(__file__).resolve().parents[1] / "backend" / "SuburbLens.Api" / "Program.cs"
    routes = set(re.findall(r'Map(?:Get|Post|Put|Patch|Delete)\("(/api/suburbs/[^"]+)"', api.read_text(encoding="utf-8")))
    other_routes = {
        "/api/suburbs/search",  # search tool and comparison disambiguation
        "/api/suburbs/search/batch",  # used inside the comparison tool
        "/api/suburbs/tenure/batch",  # used inside the comparison tool
        "/api/suburbs/{salCode}/nearby",  # nearby tool
        "/api/suburbs/rank",  # discovery tool
        "/api/suburbs/popular",  # reserved for the UI and a future popularity tool
        "/api/suburbs/heatmap",  # geometry is reserved for the map UI
    }
    assert routes == other_routes | {entry["endpoint"] for entry in METRICS.values()}
    assert set(METRICS) == set(get_args(ComparisonMetric))


def _row(name, code, state="New South Wales"):
    return {"salName": name, "salCode": code, "stateName": state,
            "gccsaName": "Greater Sydney" if state == "New South Wales" else "Greater Melbourne"}


def test_comparison_keeps_input_order_uses_batches_and_returns_partial_data(monkeypatch):
    places = [_row("Glebe", "11703"), _row("Ashfield", "10100")]
    shared_tenure = {"sa2Code": "123456789", "sa2Name": "Shared area", "tenure": {"rent": {"y2021": 46}}}
    responses = {
        "/api/suburbs/search/batch": places,
        "/api/suburbs/tenure/batch": [{"salCode": row["salCode"], **shared_tenure} for row in places],
        "/api/suburbs/11703/crime": {
            "periods": [{"yearEnding": 2026, "total": 20}],
            "benchmark": {"percentileRank": 0.2},
        },
        "/api/suburbs/10100/crime": {"error": "timeout"},
        "/api/suburbs/10100/distances": {"distances": [
            {"name": "Sydney CBD", "category": "cbd", "distanceMeters": 7000},
            {"name": "University of Sydney", "shortName": "USYD", "category": "university", "distanceMeters": 5000},
        ]},
        "/api/suburbs/11703/distances": {"error": "not_found"},
    }

    async def get(path, **params):
        if path.endswith("search/batch"):
            assert params["names"] == ["Ashfield", "Glebe"]
        if path.endswith("tenure/batch"):
            assert params["salCodes"] == ["10100", "11703"]
        return responses[path]

    monkeypatch.setattr(suburb_tools, "_get", get)
    answer = asyncio.run(suburb_tools.compare_suburbs.ainvoke({
        "suburbs": [{"name": "Ashfield"}, {"name": "Glebe"}],
        "metrics": ["tenure", "crime", "distances"], "destination": "USYD",
    }))
    ashfield, glebe = answer["suburbs"]
    assert [ashfield["salName"], glebe["salName"]] == ["Ashfield", "Glebe"]
    assert ashfield["metrics"]["tenure"] == glebe["metrics"]["tenure"]
    assert ashfield["metrics"]["crime"] == {"unavailable": "timeout"}
    assert ashfield["metrics"]["distances"]["distances"][0]["distanceMeters"] == 5000
    assert glebe["metrics"]["crime"]["totalIncidents"] == 20
    assert "ratePercentile" not in glebe["metrics"]["crime"]


def test_comparison_asks_about_ambiguous_or_misspelled_names_before_fetching_profiles(monkeypatch):
    get = AsyncMock(side_effect=[
        [_row("Richmond (NSW)", "13375"), _row("Richmond (Vic.)", "22170", "Victoria")],
        [_row("Glebe (NSW)", "11645")],
    ])
    monkeypatch.setattr(suburb_tools, "_get", get)
    result = asyncio.run(suburb_tools.compare_suburbs.ainvoke({
        "suburbs": [{"name": "Richmond"}, {"name": "Glebbe"}], "metrics": ["crime"],
    }))
    same_name, typo = result["clarifySuburbs"]
    assert len(same_name["candidates"]) == 2
    assert [candidate["salName"] for candidate in typo["candidates"]] == ["Glebe (NSW)"]
    assert get.await_count == 2


@pytest.mark.parametrize("names", [
    ("Ashfield NSW", "Glebe NSW"),
    ("Ashfield (NSW) - Greater Sydney", "Glebe (NSW) - Greater Sydney"),
    ("Ashfield, New South Wales", "Glebe, New South Wales"),
    ("Ashfield (NSW)", "Glebe (NSW)"),
])
def test_comparison_resolves_names_with_state_qualifiers(monkeypatch, names):
    places = [
        _row("Ashfield (NSW)", "10099"),
        _row("Glebe (NSW)", "11645"),
        _row("Ashfield", "20100", "Victoria"),
        _row("Glebe", "21703", "Victoria"),
    ]

    async def get(path, **params):
        if path == "/api/suburbs/search/batch":
            assert params["names"] == ["Ashfield", "Glebe"]
            return places
        totals = {"/api/suburbs/10099/crime": 120, "/api/suburbs/11645/crime": 160}
        return {"periods": [{"yearEnding": 2026, "total": totals[path]}]}

    monkeypatch.setattr(suburb_tools, "_get", get)
    result = asyncio.run(suburb_tools.compare_suburbs.ainvoke({
        "suburbs": [{"name": name} for name in names], "metrics": ["crime"],
    }))

    assert [row["salName"] for row in result["suburbs"]] == ["Ashfield (NSW)", "Glebe (NSW)"]
    assert [row["metrics"]["crime"]["totalIncidents"] for row in result["suburbs"]] == [120, 160]


@pytest.mark.parametrize("glebe_in_batch", [True, False])
def test_comparison_prefers_official_name_to_similar_suburbs(monkeypatch, glebe_in_batch):
    ultimo = _row("Ultimo", "14024")
    glebe = _row("Glebe (NSW)", "11645")

    async def get(path, **params):
        if path == "/api/suburbs/search/batch":
            return [ultimo, glebe] if glebe_in_batch else [ultimo]
        if path == "/api/suburbs/search":
            assert not glebe_in_batch and params["q"] == "Glebe"
            return [_row("Glenorie", "11677"), glebe]
        totals = {"/api/suburbs/14024/crime": 20, "/api/suburbs/11645/crime": 30}
        return {"periods": [{"yearEnding": 2026, "total": totals[path]}]}

    monkeypatch.setattr(suburb_tools, "_get", get)
    result = asyncio.run(suburb_tools.compare_suburbs.ainvoke({
        "suburbs": [{"name": "Ultimo", "state": "NSW"}, {"name": "Glebe", "state": "NSW"}],
        "metrics": ["crime"],
    }))

    assert [row["salName"] for row in result["suburbs"]] == ["Ultimo", "Glebe (NSW)"]
    assert [row["metrics"]["crime"]["totalIncidents"] for row in result["suburbs"]] == [20, 30]


@pytest.mark.parametrize("name,expected", [
    ("Bellfield", ["Bellfield (Banyule - Vic.)", "Bellfield (Darebin - Vic.)"]),
    ("Bellfield (Banyule)", ["Bellfield (Banyule - Vic.)", "Carlton (Vic.)"]),
])
def test_comparison_preserves_local_area_qualifiers(monkeypatch, name, expected):
    places = [
        _row("Bellfield (Banyule - Vic.)", "20198", "Victoria"),
        _row("Bellfield (Darebin - Vic.)", "20199", "Victoria"),
        _row("Carlton (Vic.)", "20495", "Victoria"),
    ]

    async def get(path, **params):
        if path == "/api/suburbs/search/batch":
            return places
        return {"periods": [{"yearEnding": 2026, "total": 20}]}

    monkeypatch.setattr(suburb_tools, "_get", get)
    result = asyncio.run(suburb_tools.compare_suburbs.ainvoke({
        "suburbs": [{"name": name, "state": "VIC"}, {"name": "Carlton (Vic.)"}],
        "metrics": ["crime"],
    }))

    if name == "Bellfield":
        assert [row["salName"] for row in result["clarifySuburbs"][0]["candidates"]] == expected
    else:
        assert [row["salName"] for row in result["suburbs"]] == expected
