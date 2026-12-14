"""Bounded, data-only format for rolling chat summaries."""

from datetime import date
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, StringConstraints, ValidationError


SalCode = Annotated[str, StringConstraints(pattern=r"^[12][0-9]{4}$")]
Label = Annotated[str, StringConstraints(
    min_length=1, max_length=80, pattern=r"^[\p{L}\p{N}][\p{L}\p{M}\p{N} .'’&()/\-]*$",
)]


class SummarySuburb(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    name: Label
    sal_code: SalCode
    state: Literal["NSW", "VIC"] | None = None


class SummaryFact(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    sal_code: SalCode
    metric: Literal[
        "owned_pct", "mortgage_pct", "rented_pct", "university_pct", "language_pct",
        "birth_country_pct", "crime_incidents", "crime_incidents_per_100k", "population_density", "amenity_count",
        "distance_km", "apartment_share_pct", "attached_per_100_houses",
    ]
    value: FiniteFloat
    year: int | None = Field(default=None, ge=2000, le=2100)
    category: Label | None = None
    population_date: date | None = None


class ConversationSummary(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    suburbs: list[SummarySuburb] = Field(max_length=8)
    facts: list[SummaryFact] = Field(max_length=12)


def parse_summary(value: object) -> ConversationSummary | None:
    """Treat old free-form summaries and malformed output as unavailable."""
    if not isinstance(value, str) or not value or len(value) > 4096:
        return None
    try:
        return ConversationSummary.model_validate_json(value)
    except ValidationError:
        return None
