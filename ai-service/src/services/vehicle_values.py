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
    "brand", "manufacturer", "mfr", "name", "description", "component", "components",
    "make/model", "year/make/model", "vehicle make", "vehicle model", "model year",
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


# ── Year evidence (TE-11) ────────────────────────────────────────────────────
# Brochures are full of four-digit numbers that are not the vehicle's model year:
# "EPA 2013" emission standards, brand names like "Premium 2000+", "2014/2017 GHG",
# copyright and revision dates. A year is only suggested when the text ties it to the
# vehicle (a model-year cue, or next to the make/model); otherwise it stays blank.
import re as _re

_YEAR_CUE_RE = _re.compile(r"(model\s*year|\bm\.?y\.?\b|\byear\b|\byr\b|\bmodel\b)", _re.I)
_BAD_BEFORE_RE = _re.compile(
    r"(epa|ghg|carb|emission[s]?|tier|euro|nox|obd|©|\(c\)|copyright|rev\.?|revised|revision|"
    r"form|printed|effective|edition|version|since|est\.?|established|/)\s*[-:#]?\s*$",
    _re.I,
)
_BAD_AFTER_RE = _re.compile(r"^\s*(\+|/\s*\d{2,4}|-\s*\d{4}|\s*epa|\s*ghg|\s*emission)", _re.I)


def year_has_vehicle_evidence(year: object, text: str, make: str | None = None, model: str | None = None) -> bool:
    """True when at least one occurrence of `year` in `text` reads as a model year."""
    y = clean_vehicle_year(year)
    if not y or not text:
        return False
    hay = text
    near_terms = [t.lower() for t in (make, model) if t and len(str(t)) >= 2]
    for m in _re.finditer(rf"(?<![\d.,]){y}(?![\d,])", hay):
        before = hay[max(0, m.start() - 30):m.start()]
        after = hay[m.end():m.end() + 12]
        if _BAD_BEFORE_RE.search(before) or _BAD_AFTER_RE.match(after):
            continue
        window = hay[max(0, m.start() - 40):m.end() + 40].lower()
        if any(term in window for term in near_terms):
            # the year must not be part of the make/model name itself ("Premium 2000+")
            if not any(str(y) in term for term in near_terms):
                return True
        if _YEAR_CUE_RE.search(hay[max(0, m.start() - 25):m.start()]):
            return True
    return False
