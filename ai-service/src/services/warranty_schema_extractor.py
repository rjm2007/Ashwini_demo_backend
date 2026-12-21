"""Two-pass WARR-1172 warranty schema extractor (provider-agnostic)."""

from __future__ import annotations

import json
import logging
import re
from pathlib import Path

from .coverage_classify_heuristic import heuristic_classify_row
from .llm_service import LlmService
from .warranty_normalizer import normalize_warranty_schema
from .coverage_row_validator import report_notes, validate_coverage_rows
from .warranty_table_bridge import build_raw_row, should_use_table_bridge, table_rows_to_coverage_components

logger = logging.getLogger("warranty_extractor")

_PROMPT_DIR = Path(__file__).resolve().parent.parent / "prompts"
_DURATION_HINT_RE = re.compile(
    r"\b(\d+\s*(?:month|months|mo|year|years|day|days)|\d[\d,]*\s*(?:mile|miles|km))\b",
    re.IGNORECASE,
)
_CODE_HINT_RE = re.compile(r"\b[A-Z]\d{3,4}\b")
_LOL_RE = re.compile(r"\$[\d,]+")


def _parse_json(raw: str) -> dict:
    s = (raw or "").strip()
    if s.startswith("```"):
        s = re.sub(r"^```(?:json)?\s*", "", s)
        s = re.sub(r"\s*```$", "", s)
    return json.loads(s.strip())


def _load_prompt(name: str) -> str:
    return (_PROMPT_DIR / name).read_text(encoding="utf-8")


def _chunked(items: list, size: int):
    for i in range(0, len(items), size):
        yield items[i : i + size]


def _coverage_region_text(
    md_content: str,
    plain_text: str,
    tables_text: str,
    profile_hint: str = "",
) -> str:
    parts = []
    if tables_text.strip():
        parts.append(tables_text.strip())
    if md_content.strip():
        parts.append(md_content.strip())
    if plain_text.strip():
        parts.append(plain_text.strip())
    combined = "\n\n".join(parts)
    if profile_hint:
        combined = f"Coverage region hint: {profile_hint}\n\n{combined}"
    return combined[:120000]


def _estimate_row_count(text: str) -> int:
    lines = [ln for ln in text.splitlines() if ln.strip()]
    coded = sum(1 for ln in lines if _CODE_HINT_RE.search(ln) and _DURATION_HINT_RE.search(ln))
    if coded >= 3:
        return coded
    return sum(1 for ln in lines if _DURATION_HINT_RE.search(ln))


def classify_and_enrich_rows(
    document_id: str,
    rows: list[dict],
    llm: LlmService | None = None,
) -> list[dict]:
    """LLM classify/enrich pass with heuristic fallback."""
    if not rows:
        return rows
    llm = llm or LlmService()
    enriched_map: dict[str, dict] = {}
    try:
        for batch in _chunked(rows, 15):
            payload = [
                {
                    "coverage_id": r["coverage_id"],
                    "raw_text": r.get("coverage_name_raw")
                    or (r.get("source_reference") or {}).get("text_reference")
                    or r.get("coverage_name"),
                    "duration_text": (r.get("coverage_period") or {}).get("duration_text"),
                }
                for r in batch
            ]
            out = llm.small_model_call(
                json.dumps(payload),
                _load_prompt("classify_coverage_rows.txt"),
                stage="schema_classify",
                document_id=document_id,
            )
            for item in _parse_json(out).get("rows") or []:
                cid = str(item.get("coverage_id") or "")
                if cid:
                    enriched_map[cid] = item
    except Exception as exc:
        logger.warning("[%s] classify_and_enrich_rows LLM failed: %s", document_id, exc)

    for r in rows:
        cid = str(r.get("coverage_id") or "")
        e = enriched_map.get(cid) or heuristic_classify_row(r)
        r["coverage_name"] = e.get("coverage_name") or r.get("coverage_name")
        r["coverage_type"] = e.get("coverage_type") or "Basic"
        r["coverage_hierarchy"] = e.get("coverage_hierarchy") or {
            "system": "Basic",
            "subsystem": None,
            "component_group": None,
            "component": None,
        }
        for opt in ("limit_of_liability", "deductible", "plan_tier"):
            if e.get(opt) not in (None, "", {}):
                r[opt] = e[opt]
        r.pop("coverage_name_raw", None)
    return rows


def extract_exclusions_conditions(
    document_id: str,
    full_text: str,
    llm: LlmService | None = None,
) -> dict:
    """FIX D: extract general_exclusions and general_conditions."""
    text = (full_text or "").strip()
    if not text or len(text) < 200:
        return {"general_exclusions": [], "general_conditions": []}
    low = text.lower()
    if not any(k in low for k in ("exclusion", "condition", "not covered", "waiting period", "maintenance")):
        return {"general_exclusions": [], "general_conditions": []}
    llm = llm or LlmService()
    try:
        out = llm.small_model_call(
            f"Extract exclusions and conditions from:\n\n{text[:80000]}",
            _load_prompt("extract_exclusions.txt"),
            stage="schema_exclusions",
            document_id=document_id,
        )
        payload = _parse_json(out)
        exclusions = (payload.get("general_exclusions") or [])[:25]
        conditions = (payload.get("general_conditions") or [])[:25]
        return {"general_exclusions": exclusions, "general_conditions": conditions}
    except Exception as exc:
        logger.warning("[%s] extract_exclusions_conditions failed: %s", document_id, exc)
        return {"general_exclusions": [], "general_conditions": []}


_CAP_RE = re.compile(
    r"(?:expires?|ends?|terminates?|expiration|coverage\s+ends|not\s+(?:be\s+)?eligible\s+(?:beyond|after|over))"
    r"[^.\n]{0,60}?(\d{1,3}(?:,\d{3})+|\d+\s*[kK])\s*(?:total\s+)?(?:miles?|mi)\b",
    re.IGNORECASE,
)
_CAP_CLASS_RE = re.compile(r"\bclass\s*([1-8](?:\s*(?:-|to|&|and)\s*[1-8])?)\b", re.IGNORECASE)


def _to_miles(raw: str) -> int | None:
    t = raw.replace(",", "").replace(" ", "").lower()
    try:
        return int(float(t[:-1]) * 1000) if t.endswith("k") else int(t)
    except ValueError:
        return None


def regex_eligibility_caps(pages_text: list[dict] | None, plain_text: str = "") -> list[dict]:
    """Deterministic backup for document-level total-mileage caps written as prose."""
    pages = pages_text or [{"page": None, "text": plain_text or ""}]
    caps: list[dict] = []
    seen: set[tuple] = set()
    for p in pages:
        text = p.get("text") or ""
        for m in _CAP_RE.finditer(text):
            miles = _to_miles(m.group(1))
            if not miles or miles < 1000:
                continue
            start = max(0, text.rfind("\n", 0, max(0, m.start() - 200)))
            context = text[start:m.end() + 40]
            classes = sorted({c.group(1).replace(" ", "") for c in _CAP_CLASS_RE.finditer(text[max(0, m.start() - 200):m.end()])})
            applies_to = ", ".join(f"Class {c}" for c in classes) or None
            key = (miles, applies_to)
            if key in seen:
                continue
            seen.add(key)
            caps.append({
                "cap_type": "total_mileage",
                "max_total_miles": miles,
                "max_age_months": None,
                "applies_to": applies_to,
                "text": re.sub(r"\s+", " ", context).strip()[:300],
                "page": p.get("page"),
                "source": "regex",
            })
    return caps


def extract_exclusions_and_caps(
    document_id: str,
    full_text: str,
    pages_text: list[dict] | None = None,
    llm: LlmService | None = None,
) -> dict:
    """Act 2 pass for TE-2/TE-7: document exclusions, per-coverage exclusions and
    document-level eligibility caps. Returns
    {general_exclusions, general_conditions, coverage_exclusions, eligibility_caps}."""
    empty = {"general_exclusions": [], "general_conditions": [], "coverage_exclusions": [], "eligibility_caps": []}
    text = (full_text or "").strip()
    caps = regex_eligibility_caps(pages_text, text)
    if not text or len(text) < 200:
        return {**empty, "eligibility_caps": caps}
    llm = llm or LlmService()
    try:
        out = llm.small_model_call(
            f"Extract exclusions, conditions and eligibility caps from:\n\n{text[:80000]}",
            _load_prompt("extract_exclusions_caps.txt"),
            stage="schema_exclusions",
            document_id=document_id,
            json_mode=True,
        )
        payload = _parse_json(out)
    except Exception as exc:
        logger.warning("[%s] extract_exclusions_and_caps failed: %s", document_id, exc)
        return {**empty, "eligibility_caps": caps}

    def _items(key: str, limit: int) -> list:
        val = payload.get(key) or []
        return [v for v in val if isinstance(v, dict)][:limit] if isinstance(val, list) else []

    llm_caps = []
    for c in _items("eligibility_caps", 10):
        miles = c.get("max_total_miles")
        try:
            miles = int(str(miles).replace(",", "")) if miles not in (None, "") else None
        except ValueError:
            miles = None
        months = c.get("max_age_months")
        try:
            months = int(months) if months not in (None, "") else None
        except (TypeError, ValueError):
            months = None
        if miles is None and months is None:
            continue
        llm_caps.append({
            "cap_type": c.get("cap_type") or ("total_mileage" if miles else "vehicle_age"),
            "max_total_miles": miles,
            "max_age_months": months,
            "applies_to": c.get("applies_to"),
            "text": str(c.get("text") or "")[:300],
            "page": c.get("page"),
            "source": "llm",
        })
    have = {(c["max_total_miles"], c["max_age_months"]) for c in llm_caps}
    merged_caps = llm_caps + [c for c in caps if (c["max_total_miles"], c["max_age_months"]) not in have]

    cov_ex = []
    for c in _items("coverage_exclusions", 40):
        items = [str(i).strip() for i in (c.get("items") or []) if str(i).strip()]
        if not items:
            continue
        cov_ex.append({
            "coverage": str(c.get("coverage") or "").strip(),
            "items": items[:30],
            "text": str(c.get("text") or "")[:500],
            "page": c.get("page"),
        })
    general = []
    for e in _items("general_exclusions", 40):
        general.append({
            "title": str(e.get("title") or "").strip() or "Exclusion",
            "text": str(e.get("text") or "")[:800],
            "items": [str(i).strip() for i in (e.get("items") or []) if str(i).strip()][:60],
            "page": e.get("page"),
        })
    return {
        "general_exclusions": general,
        "general_conditions": _items("general_conditions", 25),
        "coverage_exclusions": cov_ex,
        "eligibility_caps": merged_caps,
    }


_MATCH_STOP = {"and", "the", "for", "with", "coverage", "warranty", "extended", "parts", "components"}


def _match_key(text: str) -> set[str]:
    t = re.sub(r"\b([a-z]{1,3})[\s-]?(\d)", r"\1\2", (text or "").lower())  # "PX-9" -> "px9"
    return {w for w in re.findall(r"[a-z0-9]+", t)
            if (len(w) >= 3 or any(c.isdigit() for c in w)) and w not in _MATCH_STOP}


def _ids(key: set[str]) -> set[str]:
    """Tokens with digits (px9, u06a, plan "2"): when present they must all match."""
    return {w for w in key if any(c.isdigit() for c in w)}


def attach_coverage_exclusions(rows: list[dict], coverage_exclusions: list[dict]) -> list[dict]:
    """Copy per-coverage exclusion items onto the matching coverage row as
    row["exclusions"] (list of str). Returns the entries no row matched."""
    unmatched = []
    for ce in coverage_exclusions or []:
        key = _match_key(ce.get("coverage") or "")
        best, best_score = None, 0.0
        for row in rows:
            rk = _match_key(" ".join(str(x or "") for x in (
                row.get("coverage_name"), row.get("coverage_id"),
                (row.get("source_reference") or {}).get("text_reference"),
            )))
            if not key or not rk:
                continue
            if _ids(key) and not _ids(key) <= rk:
                continue
            score = len(key & rk) / len(key)
            if score > best_score:
                best, best_score = row, score
        if best is not None and best_score >= 0.6:
            merged = list(dict.fromkeys((best.get("exclusions") or []) + ce["items"]))
            best["exclusions"] = merged
            refs = best.setdefault("exclusion_refs", [])
            refs.append({"text": ce.get("text"), "page": ce.get("page")})
            ce["coverage_id"] = best.get("coverage_id")
        else:
            ce["coverage_id"] = None
            unmatched.append(ce)
    return unmatched


def extract_profile(
    document_id: str,
    md_content: str,
    plain_text: str,
    filename: str = "",
    llm: LlmService | None = None,
) -> dict:
    """Pass 1: document profile + applicability (LLM)."""
    llm = llm or LlmService()
    header_text = "\n\n".join(
        part for part in [(plain_text or "")[:8000], (md_content or "")[:4000]] if part
    )
    profile_prompt = _load_prompt("extract_profile.txt")
    profile_raw = llm.small_model_call(
        f"Document text (first pages):\n{header_text}\n\nFilename: {filename}",
        profile_prompt,
        stage="schema_profile",
        document_id=document_id,
    )
    profile = _parse_json(profile_raw)
    return profile


def extract_coverage_components(
    document_id: str,
    md_content: str,
    plain_text: str,
    tables_text: str = "",
    structured_tables: list[dict] | None = None,
    region_hint: str = "",
    llm: LlmService | None = None,
) -> dict:
    """Pass 2: coverage rows via table bridge or LLM."""
    if should_use_table_bridge(structured_tables, tables_text):
        rows = table_rows_to_coverage_components(structured_tables, tables_text)
        # TE-1: re-pair codes with the description on their own source line and
        # require the mileage the source row states, before rows are classified.
        rows, report = validate_coverage_rows(rows, structured_tables, build_row=build_raw_row)
        rows = classify_and_enrich_rows(document_id, rows, llm=llm)
        return {
            "coverage_components": rows,
            "general_conditions": [],
            "general_exclusions": [],
            "source": "table_bridge",
            "extraction_notes": report_notes(report),
            "row_check": {k: v for k, v in report.items() if v},
        }

    llm = llm or LlmService()
    region_text = _coverage_region_text(md_content, plain_text, tables_text, region_hint)
    coverage_prompt = _load_prompt("extract_coverage.txt")
    coverage_raw = llm.small_model_call(
        f"Extract all coverage rows from this document region:\n\n{region_text}",
        coverage_prompt,
        stage="schema_coverage",
        document_id=document_id,
    )
    payload = _parse_json(coverage_raw)
    rows = payload.get("coverage_components") or []
    # LLM rows: flag (not rewrite) rows that disagree with a coded source table, and
    # fill a mileage limit the row's own quoted text states.
    rows, report = validate_coverage_rows(rows, structured_tables, build_row=None)
    rows = classify_and_enrich_rows(document_id, rows, llm=llm)
    payload["coverage_components"] = rows
    payload["source"] = "llm"
    payload["row_check"] = {k: v for k, v in report.items() if v}
    payload.setdefault("extraction_notes", []).extend(report_notes(report))
    dollar_count = len(_LOL_RE.findall(region_text))
    lol_count = sum(1 for r in rows if (r.get("limit_of_liability") or {}).get("amount"))
    if dollar_count > lol_count:
        payload.setdefault("extraction_notes", []).append(
            f"Anti-omission: {dollar_count} $ amounts in text vs {lol_count} LOL fields extracted."
        )
    return payload


def extract_warranty_schema(
    document_id: str,
    md_content: str,
    plain_text: str,
    tables_text: str = "",
    page_count: int | None = None,
    structured_sections: list[dict] | None = None,
    structured_tables: list[dict] | None = None,
    filename: str = "",
    existing_vehicle: dict | None = None,
    llm: LlmService | None = None,
) -> dict:
    """Return one WARR-1172-shaped dict."""
    llm = llm or LlmService()
    header_text = "\n\n".join(
        part for part in [(plain_text or "")[:8000], (md_content or "")[:4000]] if part
    )
    profile_prompt = _load_prompt("extract_profile.txt")
    profile_raw = llm.small_model_call(
        f"Document text (first pages):\n{header_text}\n\nFilename: {filename}",
        profile_prompt,
        stage="schema_profile",
        document_id=document_id,
    )
    profile_payload = _parse_json(profile_raw)
    region_hint = profile_payload.pop("coverage_region_hint", "") or ""

    coverage_payload = extract_coverage_components(
        document_id,
        md_content=md_content,
        plain_text=plain_text,
        tables_text=tables_text,
        structured_tables=structured_tables,
        region_hint=region_hint,
        llm=llm,
    )

    full_text = _coverage_region_text(md_content, plain_text, tables_text, region_hint)
    exclusions_payload = extract_exclusions_conditions(document_id, full_text, llm=llm)

    schema: dict = {
        "document": profile_payload.get("document") or {},
        "warranty_program": profile_payload.get("warranty_program") or {},
        "asset_context": profile_payload.get("asset_context") or {},
        "applicability": profile_payload.get("applicability") or {},
        "coverage_components": coverage_payload.get("coverage_components") or [],
        "general_conditions": exclusions_payload.get("general_conditions")
        or coverage_payload.get("general_conditions")
        or [],
        "general_exclusions": exclusions_payload.get("general_exclusions")
        or coverage_payload.get("general_exclusions")
        or [],
        "source_references": [],
        "extraction_notes": list(coverage_payload.get("extraction_notes") or []),
    }
    if coverage_payload.get("source") == "table_bridge":
        schema["extraction_notes"].append("Coverage rows extracted deterministically from Docling tables.")

    region_text = full_text
    expected = _estimate_row_count(region_text)
    actual = len(schema["coverage_components"])
    if expected > 0 and actual < max(1, int(expected * 0.6)):
        schema["extraction_notes"].append(
            f"Row count check: extracted {actual} rows vs ~{expected} table/duration hints — review recommended."
        )
        logger.warning(
            "[%s] coverage anti-omission: extracted=%d expected~=%d",
            document_id,
            actual,
            expected,
        )

    schema = normalize_warranty_schema(
        schema,
        filename=filename,
        existing_vehicle=existing_vehicle,
    )
    return schema
