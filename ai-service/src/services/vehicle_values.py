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


# ── Model-year ranges (2026-12-22) ───────────────────────────────────────────
# One maker's warranty often covers several model years: "2019-2023 Model Year",
# "Model years 2019 through 2023", "applies to MY 2019 - 2023 trucks". Only a range
# tied to a model-year cue counts; a bare "2019-2023" may be a coverage period.
_Y = r"(19[5-9]\d|20\d{2})"
_SEP = r"\s*(?:-|–|—|to|through|thru)\s*"
_RANGE_RES = (
    _re.compile(rf"(?:model[\s-]*years?|\bm\.?y\.?\b)\s*[:(]?\s*{_Y}{_SEP}{_Y}(?!\d)", _re.I),
    _re.compile(rf"(?<!\d){_Y}{_SEP}{_Y}\s*(?:model[\s-]*years?|\bm\.?y\.?\b|models?\b)", _re.I),
)
MAX_YEAR_SPAN = 30


def find_model_year_range(text: str, schema_range: tuple[object, object] | None = None) -> tuple[int, int] | None:
    """(first, last) model year when the text names exactly one model-year range, else None.

    schema_range: the extractor's applicability.model_years (from, to); used only when the
    same "from - to" range is written in the text."""
    if not text:
        return None
    found: set[tuple[int, int]] = set()
    for rx in _RANGE_RES:
        for m in rx.finditer(text):
            a, b = int(m.group(1)), int(m.group(2))
            if a < b <= a + MAX_YEAR_SPAN:
                found.add((a, b))
    if not found and schema_range:
        a, b = clean_vehicle_year(schema_range[0]), clean_vehicle_year(schema_range[1])
        if a and b and a < b <= a + MAX_YEAR_SPAN and _re.search(rf"(?<!\d){a}{_SEP}{b}(?!\d)", text):
            found.add((a, b))
    return next(iter(found)) if len(found) == 1 else None


# ── Plan purchase date of an Extended warranty (2026-12-23) ─────────────────
# "Plan Purchase Date: September 12, 2022", "the Plan Purchase Date of 2025-01-15",
# "Contract purchase date 01/15/2025", "Date of purchase: 15 January 2025".
_MONTHS = {m: i for i, m in enumerate(
    ["january", "february", "march", "april", "may", "june", "july", "august", "september",
     "october", "november", "december"], 1)}
_MONTHS.update({k[:3]: v for k, v in list(_MONTHS.items())})
_MON = r"(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)"
_DATE_RES = (
    (_re.compile(r"(\d{4})-(\d{1,2})-(\d{1,2})"), "ymd"),
    (_re.compile(rf"{_MON}\.?\s+(\d{{1,2}}),?\s+(\d{{4}})", _re.I), "mdy_name"),
    (_re.compile(rf"(\d{{1,2}})\s+{_MON}\.?,?\s+(\d{{4}})", _re.I), "dmy_name"),
    (_re.compile(r"(\d{1,2})/(\d{1,2})/(\d{4})"), "mdy"),
)
_PLAN_LABEL_RE = _re.compile(
    r"(?:(?:plan|contract|agreement|service\s+contract|coverage)\s+(?:purchase|sale|effective|start)\s+date"
    r"|date\s+of\s+(?:purchase|sale)|(?:plan|contract|agreement)\s+date)"
    r"[\s:|\-–]*(?:(?:is|of|was)\s+)?",
    _re.I,
)


def _parse_date_at(text: str):
    from datetime import date
    for rx, kind in _DATE_RES:
        m = rx.match(text)
        if not m:
            continue
        try:
            if kind == "ymd":
                y, mo, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
            elif kind == "mdy_name":
                mo, d, y = _MONTHS[m.group(1).lower()[:3]], int(m.group(2)), int(m.group(3))
            elif kind == "dmy_name":
                d, mo, y = int(m.group(1)), _MONTHS[m.group(2).lower()[:3]], int(m.group(3))
            else:
                mo, d, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
            return date(y, mo, d)
        except (ValueError, KeyError):
            return None
    return None


def find_plan_purchase_date(text: str):
    """The plan/contract purchase date written in an Extended warranty, as 'YYYY-MM-DD', else None.
    Only a date right after a purchase-date label counts; future or pre-1990 dates are ignored."""
    from datetime import date
    if not text:
        return None
    found = set()
    for m in _PLAN_LABEL_RE.finditer(text):
        d = _parse_date_at(text[m.end():m.end() + 30])
        if d and date(1990, 1, 1) <= d <= date.today():
            found.add(d)
    return min(found).isoformat() if len(found) == 1 else None
