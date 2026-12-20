"""Guards for vehicle fields extracted from documents.

Blank registration forms print their field labels ("YEAR MAKE MODEL ENGINE"), and
extractors sometimes return those labels as values. A label is not a vehicle, so it
is dropped and the field stays empty for the reviewer to fill.
"""
from __future__ import annotations

_LABELS = frozenset({
    "make", "model", "year", "engine", "vin", "vehicle", "vehicle id", "vehicle id number",
    "chassis", "unit", "unit number", "type", "series", "trim", "mileage", "odometer",
    "n/a", "na", "none", "null", "unknown", "not specified", "not provided", "tbd", "-", "--",
})


def clean_vehicle_text(value: object) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    if len(text) < 2 or text.lower().strip(" .:#") in _LABELS:
        return None
    return text


def clean_vehicle_year(value: object) -> int | None:
    try:
        year = int(str(value).strip()[:4])
    except (TypeError, ValueError):
        return None
    return year if 1950 <= year <= 2100 else None
