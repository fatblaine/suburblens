"""Data sources and comparison rules shared by the prompt and suburb tools."""

import json
from pathlib import Path


METRICS = json.loads(Path(__file__).with_name("suburb_metrics.json").read_text(encoding="utf-8"))


def metric_guidance() -> str:
    return "\n".join(
        f"- {key}: {spec['source']}; {spec['geography']}; {spec['period']}; "
        f"{spec['units']}. {spec['rules']}"
        for key, spec in METRICS.items()
    )


def crime_data(response: dict) -> dict:
    """Keep the latest published rate separate from the incident totals."""
    if "error" in response:
        return response

    periods = response.get("periods") or []
    if not periods:
        return {"error": "not_found", "message": "No recorded incident statistics are available."}

    latest = max(periods, key=lambda period: period["yearEnding"])
    rate = response.get("residentRate")
    if rate and rate.get("yearEnding") != latest["yearEnding"]:
        rate = None
    has_rate = rate is not None and rate.get("incidentsPer100k") is not None
    reasons = METRICS["crime"]["missingRateReasons"]
    unavailable = None if has_rate else reasons.get(
        rate.get("status") if rate else None, "No resident rate is available for this reporting year."
    )
    return {
        **response,
        "residentRate": rate if has_rate else None,
        "residentRateBenchmark": response.get("residentRateBenchmark") if has_rate else None,
        "residentRateUnavailableReason": unavailable,
    }
