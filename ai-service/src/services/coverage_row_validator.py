"""Check extracted coverage rows against the source table (TE-1).

Scanned coverage tables are OCR'd into cells that often drift: a description cell
holds the tail of the previous row plus the head of the next, two descriptions end
up in one cell, or a code cell picks up "CLAIM JOB" from the description column.
The row parser can then pair a coverage code with the description of a different
line (1172: U06A got "Engine Emission", U06B got "AMT", Major Engine Components was
lost). This module rebuilds the code -> description pairing independently and
repairs or flags rows whose code and description came from different lines.

How the pairing is rebuilt (nothing here is specific to one PDF):
1. Per table, find the code column (most cells holding coverage codes) and the
   description column (most text among the others).
2. Read the description column top to bottom as one text stream (plus any non-code
   words found in code cells, at their vertical position). Codes are read in the
   same order.
3. Split the stream into records at the table's own row terminator: the two-word
   ending most description cells share (e.g. "CLAIM JOB"), learned from the
   document. When the number of records equals the number of codes, pair them in
   order. Otherwise fall back to geometry: each description cell belongs to the
   code whose row it starts in.
4. Compare every extracted row with its rebuilt description; repair the text and
   period when they disagree, add codes the parser lost, and require a mileage
   limit whenever the source text states one (miles / mi / K figures, OCR-tolerant).
"""

from __future__ import annotations

import logging
import re
import unicodedata
from collections import Counter

from .coverage_table_parser import _extract_codes, _parse_duration_distance

logger = logging.getLogger("coverage_row_validator")

_PAREN_TAIL_RE = re.compile(r"\s*\([^)]{0,12}\)\s*$")
_WORD_RE = re.compile(r"[A-Z0-9/&]+")


def _fold(text: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFKD", text or "") if not unicodedata.combining(c))


def ocr_normalize(text: str) -> str:
    """Undo common OCR confusions in numbers and units ("60OK MILES", "350,000 Mlles")."""
    t = _fold(text)
    prev = None
    while prev != t:
        prev = t
        t = re.sub(r"(?<=\d)[Oo](?=[\dOo,]|[Kk]\b|\s*[Kk]?\s*(?:mi|miles)\b)", "0", t)
    t = re.sub(r"\bM[il1I|][lt1I|]es\b", "Miles", t, flags=re.I)  # Mlles, Mites, M1les
    t = re.sub(r"\bM[l1|]le\b", "Mile", t, flags=re.I)
    return t


_MILEAGE_RE = re.compile(
    r"(?<![\d,.])(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s*([Kk]|,000)?\s*(?:total\s+)?(?:miles?|mi)\b",
    re.I,
)


def mileage_from_text(text: str) -> int | None:
    """First mileage figure in the text, in miles (OCR-tolerant). None if absent."""
    t = ocr_normalize(text)
    if re.search(r"unlimited\s+(?:mileage|miles)", t, re.I):
        return None
    for m in _MILEAGE_RE.finditer(t):
        num, suffix = m.group(1), (m.group(2) or "")
        try:
            value = float(num.replace(",", ""))
        except ValueError:
            continue
        if suffix.lower() == "k":
            value *= 1000
        elif suffix == ",000":
            value *= 1000
        if value >= 100:
            return int(value)
    return None


def _norm_key(text: str) -> str:
    return re.sub(r"[^A-Z0-9]", "", _fold(text).upper())


def _cell_box(cell: dict) -> tuple[float, float] | None:
    b = cell.get("bbox")
    if not isinstance(b, dict) or "t" not in b or "b" not in b:
        return None
    t, bot = float(b["t"]), float(b["b"])
    if str(b.get("coord_origin", "TOPLEFT")).upper() != "TOPLEFT":
        t, bot = -t, -bot  # BOTTOMLEFT: larger y is higher on the page
    return (min(t, bot), max(t, bot))


def _cells(tbl: dict) -> list[dict]:
    data = tbl.get("data") or {}
    cells = (data.get("table_cells") or []) if isinstance(data, dict) else []
    return [c for c in cells if isinstance(c, dict) and (c.get("text") or "").strip() and _cell_box(c)]


def _columns(cells: list[dict]) -> tuple[int | None, int | None]:
    code_counts: Counter = Counter()
    text_len: Counter = Counter()
    for c in cells:
        col = int(c.get("start_col_offset_idx", 0) or 0)
        txt = c["text"].strip()
        if _extract_codes(txt) and len(txt) <= 40:
            code_counts[col] += 1
        text_len[col] += len(txt)
    if not code_counts:
        return None, None
    code_col, n = code_counts.most_common(1)[0]
    if n < 3:
        return None, None
    others = [(ln, col) for col, ln in text_len.items() if col != code_col]
    if not others:
        return code_col, None
    return code_col, max(others)[1]


def _tail_bigram(text: str) -> str | None:
    t = _PAREN_TAIL_RE.sub("", _fold(text).upper()).strip(" -.,:;")
    words = _WORD_RE.findall(t)
    if len(words) < 2 or any(w.isdigit() for w in words[-2:]):
        return None
    return f"{words[-2]} {words[-1]}"


def learn_terminator(structured_tables: list[dict]) -> str | None:
    """The two-word ending shared by most description cells, if the tables have one."""
    counts: Counter = Counter()
    n_codes = 0
    for tbl in structured_tables or []:
        if not isinstance(tbl, dict):
            continue
        cells = _cells(tbl)
        code_col, desc_col = _columns(cells)
        if code_col is None or desc_col is None:
            continue
        for c in cells:
            col = int(c.get("start_col_offset_idx", 0) or 0)
            if col == code_col:
                n_codes += len(_extract_codes(c["text"]))
            elif col == desc_col:
                bg = _tail_bigram(c["text"])
                if bg:
                    counts[bg] += 1
    if not counts or not n_codes:
        return None
    term, n = counts.most_common(1)[0]
    return term if n >= 3 and n >= 0.25 * n_codes else None


_OCR_CLASSES = {
    "O": "[O0Q]", "0": "[O0]", "B": "[B8]", "8": "[B8]", "I": "[I1L|]", "L": "[L1I|]",
    "1": "[1IL|]", "S": "[S5]", "5": "[S5]", "Z": "[Z2]", "G": "[G6]",
}


def _ocr_word_pattern(word: str) -> str:
    """Regex for a word that tolerates common OCR letter/digit swaps (JOB ~ JO8)."""
    return "".join(_OCR_CLASSES.get(ch, re.escape(ch)) for ch in word.upper())


def _split_records(stream: str, terminator: str) -> list[str]:
    w1, w2 = terminator.split(" ", 1)
    pat = re.compile(
        rf"\b{_ocr_word_pattern(w1)}\s+{_ocr_word_pattern(w2)}\b(?:\s*\([^)]{{0,12}}\))?", re.I
    )
    records: list[tuple[int, int, str]] = []
    pos = 0
    for m in pat.finditer(stream):
        piece = stream[pos:m.end()].strip(" -")
        if piece:
            records.append((pos, m.end(), piece))
        pos = m.end()
    rest = stream[pos:].strip(" -")
    if len(re.sub(r"\W", "", rest)) >= 4:
        records.append((pos, len(stream), rest))
    return records


def _y_at(offsets: list[tuple[int, int, float, float]], pos: int) -> float:
    """Approximate page y of a character offset in the joined stream."""
    for start, end, top, bot in offsets:
        if pos < end or (start, end, top, bot) == offsets[-1]:
            frac = 0.0 if end <= start else min(1.0, max(0.0, (pos - start) / (end - start)))
            return top + (bot - top) * frac
    return offsets[-1][3] if offsets else 0.0


def rebuild_table_pairs(structured_tables: list[dict]) -> tuple[dict[str, dict], list[str]]:
    """Return ({code: {description, page, method}}, notes)."""
    terminator = learn_terminator(structured_tables)
    pairs: dict[str, dict] = {}
    notes: list[str] = []
    for ti, tbl in enumerate(structured_tables or []):
        if not isinstance(tbl, dict):
            continue
        cells = _cells(tbl)
        code_col, desc_col = _columns(cells)
        if code_col is None or desc_col is None:
            continue
        prov = tbl.get("prov") or []
        page = (prov[0].get("page_no") if prov and isinstance(prov[0], dict) else None) or 1

        codes: list[tuple[float, str, float]] = []           # (top y, code, center y)
        fragments: list[tuple[float, float, float, str]] = []  # (center, top, bottom, text)
        for c in cells:
            col = int(c.get("start_col_offset_idx", 0) or 0)
            top, bot = _cell_box(c)
            txt = _fold(c["text"]).strip()
            if col == code_col:
                found = _extract_codes(txt)
                n = max(1, len(found))
                for i, code in enumerate(found):
                    codes.append((top + (bot - top) * i / n, code, top + (bot - top) * (i + 0.5) / n))
                leftover = txt.upper()
                for code in found:
                    leftover = re.sub(rf"\b{re.escape(code)}\b", " ", leftover)
                leftover = re.sub(r"\s+", " ", leftover).strip()
                if found and len(re.sub(r"\W", "", leftover)) >= 3:
                    fragments.append(((top + bot) / 2, top, bot, leftover))
            elif col == desc_col:
                fragments.append(((top + bot) / 2, top, bot, txt))
        if len(codes) < 3:
            continue
        codes.sort()
        first_top = codes[0][0]
        fragments = sorted(f for f in fragments if f[0] >= first_top - 6)

        method = None
        assigned: list[tuple[str, str]] = []
        if terminator:
            parts, offsets, cursor = [], [], 0
            for _, top, bot, t in fragments:
                parts.append(t)
                offsets.append((cursor, cursor + len(t), top, bot))
                cursor += len(t) + 1
            stream = " ".join(parts)
            records = _split_records(stream, terminator)
            if len(records) == len(codes):
                # Equal counts can be a coincidence (one record lost, another split).
                # Accept the pairing only if every code sits within its record's
                # vertical span on the page.
                fits = all(
                    _y_at(offsets, rs) - 6 <= cy <= _y_at(offsets, max(rs, re_ - 1)) + 6
                    for (_, _, cy), (rs, re_, _) in zip(codes, records)
                )
                if fits:
                    method = f"row terminator '{terminator}'"
                    assigned = [(code, rec, method) for (_, code, _), (_, _, rec) in zip(codes, records)]
                else:
                    notes.append(f"table {ti + 1}: row-terminator split did not line up with the codes")
        if not assigned:
            # Geometry: a description cell belongs to the code whose row it starts in.
            buckets: dict[int, list[str]] = {i: [] for i in range(len(codes))}
            for y, _, _, t in fragments:
                idx = 0
                for i, (top, _, _) in enumerate(codes):
                    if y >= top - 4:
                        idx = i
                buckets[idx].append(t)
            # A cell holding two codes ("ET450 E2450") puts both descriptions in one
            # bucket: split it at the row terminator when that yields one per code.
            method = "row geometry"
            how = {i: method for i in range(len(codes))}
            if terminator:
                for i in range(len(codes) - 1):
                    if not buckets[i] and buckets[i + 1]:
                        recs = _split_records(" ".join(buckets[i + 1]), terminator)
                        # pieces after the second without any period are stray tokens
                        if len(recs) >= 2 and not any(_period_sig(r[2])[0] for r in recs[2:]):
                            buckets[i] = [recs[0][2]]
                            buckets[i + 1] = [" ".join(r[2] for r in recs[1:])]
                            how[i] = how[i + 1] = f"row terminator '{terminator}' in a shared cell"
            assigned = [(code, " ".join(buckets[i]), how[i]) for i, (_, code, _) in enumerate(codes)]
        for code, desc, how_ in assigned:
            desc = re.sub(r"\s+", " ", desc).strip(" -")
            if code not in pairs and desc:
                pairs[code] = {"description": desc, "page": page, "method": how_, "table": ti}
        notes.append(f"table {ti + 1} (page {page}): {len(codes)} codes paired by {method}")
    return pairs, notes


def _title(text: str) -> str:
    """Leading words before the first figure: what the row is about."""
    t = _fold(text).upper()
    head = _norm_key(re.split(r"\d", t, maxsplit=1)[0])
    return head[:18] if len(head) >= 4 else _norm_key(t)[:18]


def _period_sig(text: str) -> tuple[str, str]:
    duration, distance = _parse_duration_distance(ocr_normalize(text))
    return duration.lower(), _norm_key(distance)


def _row_text(row: dict) -> str:
    return str(
        row.get("coverage_name_raw")
        or (row.get("source_reference") or {}).get("text_reference")
        or ""
    )


def ensure_mileage(row: dict, source_text: str) -> str | None:
    """Fill coverage_period.mileage_limit from the row's own text when missing."""
    from .warranty_normalizer import normalize_duration_period

    period = row.get("coverage_period")
    period = period if isinstance(period, dict) else {}
    period = {**period, **normalize_duration_period(period)}
    row["coverage_period"] = period
    if period.get("mileage_limit") is not None or period.get("mileage_unit") == "unlimited":
        return None
    if period.get("range"):
        return None  # an option range ("100,000 to 500,000"), not one limit
    miles = mileage_from_text(source_text)
    if miles is None:
        no_money = re.sub(r"\$\s*[\d,.]+\s*[kKmM]?", " ", ocr_normalize(source_text))
        if re.search(r"\d[\d,]*\s*[kK]?\s*(?:miles?|mi)\b|(?<![\d$])\d{2,4}\s*[kK]\b", no_money, re.I):
            row["validation"] = {**(row.get("validation") or {}), "mileage": "stated_but_unparsed"}
            return f"{row.get('coverage_id')}: source states a mileage that could not be read; review"
        return None
    period["mileage_limit"] = miles
    period["mileage_unit"] = period.get("mileage_unit") or "miles"
    dt = period.get("duration_text") or ""
    if "mile" not in dt.lower():
        period["duration_text"] = f"{dt} / {miles:,} miles".strip(" /")
    row["validation"] = {**(row.get("validation") or {}), "mileage": "filled_from_source"}
    return f"{row.get('coverage_id')}: mileage limit {miles:,} taken from the source row"


def validate_coverage_rows(
    rows: list[dict],
    structured_tables: list[dict] | None,
    build_row=None,
) -> tuple[list[dict], dict]:
    """Repair/flag rows against the source table. build_row(code, description, page)
    creates a raw row for a code the parser lost (table-bridge path)."""
    report: dict = {"repaired": [], "added": [], "flagged": [], "mileage": [], "notes": []}
    pairs, notes = rebuild_table_pairs(structured_tables or [])
    report["notes"].extend(notes)

    by_code = {str(r.get("coverage_id") or "").upper(): r for r in rows}
    for code, src in pairs.items():
        row = by_code.get(code)
        expected = src["description"]
        if row is None:
            if build_row is not None:
                new = build_row(code, expected, src["page"])
                new["validation"] = {"status": "added_from_source", "method": src["method"]}
                rows.append(new)
                by_code[code] = new
                report["added"].append(code)
            continue
        current = _row_text(row)
        same_title = _title(current) and _title(current) == _title(expected)
        same_period = _period_sig(current) == _period_sig(expected)
        if same_title and same_period:
            continue
        exact = src["method"].startswith("row terminator")
        if not exact:
            # Geometry pairing is approximate (wrapped tails sit at the start of a cell):
            # accept when the row's own title occurs in the rebuilt text, else flag only.
            if _title(current) and _title(current) in _norm_key(expected) and same_period:
                continue
            # The row is the start of the rebuilt text (a wrapped continuation such as
            # "Months/350,000 Miles" was lost): completing it is safe.
            cur_key = _norm_key(current)
            exact = bool(same_title and len(cur_key) >= 12 and _norm_key(expected).startswith(cur_key[:30]))
        if build_row is not None and exact:
            fresh = build_row(code, expected, src["page"])
            for key in ("coverage_name_raw", "coverage_name", "coverage_period"):
                if key in fresh:
                    row[key] = fresh[key]
            ref = row.setdefault("source_reference", {})
            ref["text_reference"] = expected[:500]
            row["validation"] = {
                "status": "repaired",
                "method": src["method"],
                "previous_text": current[:200],
            }
            report["repaired"].append(code)
        else:
            row["validation"] = {
                "status": "flagged",
                "reason": "code and description come from different source lines",
                "source_text": expected[:200],
            }
            row["confidence_score"] = min(float(row.get("confidence_score") or 0.5), 0.5)
            report["flagged"].append(code)

    for row in rows:
        code = str(row.get("coverage_id") or "").upper()
        source = pairs.get(code, {}).get("description") or _row_text(row)
        note = ensure_mileage(row, source)
        if note:
            report["mileage"].append(note)
    if report["repaired"] or report["added"] or report["flagged"] or report["mileage"]:
        logger.info("coverage validator: %s", {k: v for k, v in report.items() if k != "notes"})
    return rows, report


def report_notes(report: dict) -> list[str]:
    out: list[str] = []
    if report.get("repaired"):
        out.append("Row check: repaired code/description misalignment for " + ", ".join(report["repaired"]))
    if report.get("added"):
        out.append("Row check: added rows the table parser lost: " + ", ".join(report["added"]))
    if report.get("flagged"):
        out.append("Row check: REVIEW rows whose code and description come from different lines: "
                   + ", ".join(report["flagged"]))
    out.extend(f"Row check: {m}" for m in report.get("mileage") or [])
    return out
