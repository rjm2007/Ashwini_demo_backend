"""Deterministic rules around the defect verdict.

- The warranty's own text (indexed PDF text + schema) as the source for exclusions and
  document-level caps (TE-2, TE-7, TE-10).
- Wrong-vehicle detection from makes / models / engines named in the defect text (TE-8).
- Name specificity: a coverage row that names the failed part beats a broad group row.
- A deterministic headline verdict from the applicable clauses (TE-8 / BRK-9), with
  confidence that drops when evidence is weak or clauses disagree.
"""

from __future__ import annotations

import json
import logging
import re
import threading
import time

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Document text (indexed PDF text, ordered)
# ---------------------------------------------------------------------------

_TEXT_CACHE: dict[str, tuple[float, str]] = {}
_TEXT_LOCK = threading.Lock()
_TEXT_TTL = 300.0


def _ordered_text_from_payloads(payloads: list[dict]) -> str:
    """Unique parent texts (or chunk texts when there is no parent), in page / chunk order."""
    blocks: dict[str, tuple[tuple, str]] = {}
    for p in payloads:
        text = p.get("parentChunkText") or p.get("chunkText") or ""
        if not text.strip():
            continue
        key = str(p.get("parentChunkId") or p.get("chunkId") or hash(text))
        order = (int(p.get("pageNumber") or 0), int(p.get("chunkIndex") or 0))
        if key not in blocks or order < blocks[key][0]:
            blocks[key] = (order, text)
    seen_texts: set[str] = set()
    out: list[str] = []
    for _order, text in sorted(blocks.values(), key=lambda x: x[0]):
        norm = text.strip()
        if norm in seen_texts:
            continue
        seen_texts.add(norm)
        out.append(norm)
    return "\n".join(out)


def load_document_text(document_id: str | None) -> str:
    """All indexed text of one live (not rejected/archived) document (cached briefly)."""
    if not document_id:
        return ""
    now = time.time()
    with _TEXT_LOCK:
        hit = _TEXT_CACHE.get(document_id)
        if hit and now - hit[0] < _TEXT_TTL:
            return hit[1]
    text = ""
    try:
        from qdrant_client.models import FieldCondition, Filter, MatchAny, MatchValue
        from ..services.qdrant_service import USABLE_REPOSITORIES, QdrantService

        q = QdrantService()
        flt = Filter(must=[
            FieldCondition(key="repository", match=MatchAny(any=list(USABLE_REPOSITORIES))),
            FieldCondition(key="documentId", match=MatchValue(value=document_id)),
        ])
        payloads: list[dict] = []
        offset = None
        for _ in range(10):  # at most 2,500 points
            points, offset = q.client.scroll(
                collection_name=q.collection, scroll_filter=flt, limit=250,
                with_payload=True, with_vectors=False, offset=offset,
            )
            payloads.extend(pt.payload or {} for pt in points)
            if offset is None:
                break
        text = _ordered_text_from_payloads(payloads)
    except Exception as exc:
        logger.warning("load_document_text(%s) failed: %s", document_id, exc)
    with _TEXT_LOCK:
        _TEXT_CACHE[document_id] = (now, text)
    return text


# ---------------------------------------------------------------------------
# Terms and name specificity
# ---------------------------------------------------------------------------

_STOP = {
    "the", "and", "for", "with", "from", "into", "onto", "this", "that", "has", "have", "had",
    "was", "were", "are", "is", "its", "our", "your", "my", "now", "not", "but", "out", "off",
    "all", "any", "only", "than", "then", "when", "after", "before", "near", "both", "one",
    "two", "very", "keeps", "keep", "still", "just", "again", "truck", "vehicle", "unit",
    # Words that name the vehicle itself, not the failed part ("Trailer Main Frame" must not
    # match a trailer ROOF problem just because both say "trailer").
    "trucks", "vehicles", "trailer", "trailers", "tractor", "tractors",
}
# Words that appear in many coverage names and say nothing about the failed part.
_GENERIC = {
    "system", "systems", "assembly", "assemblies", "component", "components", "coverage",
    "warranty", "basic", "major", "other", "extended", "standard", "plan", "protection",
    "quick", "reference", "parts", "part", "colors", "severe", "applications", "application",
    "services", "service", "bundle", "remote", "related", "failures", "failure", "failed",
    "production", "information", "items", "item", "only", "black", "general", "total", "core",
    "select", "comfort", "accessory", "accessories", "chassis", "structure", "body", "unlimited",
    "miles", "months", "month", "includes", "including", "excluding", "issue", "problem",
    "broken", "broke", "cracked", "crack", "leaking", "leak", "worn", "wore", "stopped",
    "working", "blew", "seized", "shorted", "light", "check", "noise", "fault",
}
_POSITIONAL = {"front", "rear", "left", "right", "upper", "lower", "inner", "outer"}
_WORD_RE = re.compile(r"[a-z][a-z0-9/]+")


def _stem(w: str) -> str:
    w = w.lower()
    for suf in ("ings", "ing", "es", "s"):
        if len(w) > 4 and w.endswith(suf):
            return w[: -len(suf)]
    return w


def _tokens(text: str) -> list[str]:
    out = []
    for w in _WORD_RE.findall((text or "").lower().replace("-", " ")):
        for part in w.split("/"):
            if len(part) >= 3 and part not in _STOP:
                out.append(part)
    return out


def component_terms(reported_defect: str, interp: dict) -> dict[str, float]:
    """Significant words of the problem: interpreted component weighs 1.0, raw text 0.5."""
    terms: dict[str, float] = {}
    for w in _tokens(str(interp.get("interpreted_component") or "")):
        if w in _GENERIC:
            continue
        terms[_stem(w)] = 0.3 if w in _POSITIONAL else 1.0
    for w in _tokens(reported_defect):
        if w in _GENERIC:
            continue
        s = _stem(w)
        weight = 0.3 if w in _POSITIONAL else 0.5
        terms[s] = max(terms.get(s, 0.0), weight)
    return terms


def _term_match(a: str, b: str) -> bool:
    if a == b:
        return True
    if len(a) >= 4 and len(b) >= 4 and (a.startswith(b) or b.startswith(a)):
        return True
    return False


_OPPOSITE = {"front": "rear", "rear": "front", "left": "right", "right": "left",
             "upper": "lower", "lower": "upper", "inner": "outer", "outer": "inner"}


def position_conflict(row: dict, terms: dict[str, float]) -> bool:
    """'Front Axle' for a REAR wheel seal: the row names the opposite position."""
    name_words = set(_tokens(str(row.get("coverage_name") or "")))
    for w in name_words & set(_OPPOSITE):
        if _OPPOSITE[w] in terms and w not in terms:
            return True
    return False


# Words that name a whole system. In "Radiator / Engine Cooling" the word "engine" only says
# where the part sits; a row matching on it alone ("Engine Internal Components") does not name
# the radiator.
_SYSTEM_WORDS_RAW = (
    "engine", "engines", "transmission", "cab", "chassis", "axle", "axles", "electrical", "emission",
    "emissions", "hvac", "fuel", "exhaust", "drivetrain", "powertrain", "brake", "brakes", "steering",
    "suspension",
)


_SYSTEM_WORDS = set(_SYSTEM_WORDS_RAW) | {_stem(w) for w in _SYSTEM_WORDS_RAW}


def _words_specificity(text: str, terms: dict[str, float]) -> float:
    system = _SYSTEM_WORDS
    score = 0.0
    used: set[str] = set()
    for w in _tokens(text):
        if w in _GENERIC:
            continue
        s = _stem(w)
        if s in used:
            continue
        best = 0.0
        for t, weight in terms.items():
            if _term_match(s, t):
                best = max(best, weight)
        if best:
            used.add(s)
            score += best
    if score:
        matched = {t for t in terms if any(_term_match(u, t) for u in used)}
        # The part words of the interpreted component (weight 1.0) that are not system words.
        part_words = {t for t, wt in terms.items() if wt >= 1.0 and t not in system}
        if matched and matched <= system and part_words and not (part_words & matched):
            score *= 0.5
    return round(score, 2)


def name_specificity(row: dict, terms: dict[str, float]) -> float:
    """How precisely a coverage row's NAME names the failed part (0 = broad / unrelated)."""
    if position_conflict(row, terms):
        return 0.0
    return _words_specificity(str(row.get("coverage_name") or ""), terms)


def text_specificity(row: dict, terms: dict[str, float]) -> float:
    """How clearly a coverage row's TEXT (not its name) names the failed part.
    'Basic Vehicle Coverage: ... engine, transmission, alternator and starter motor'."""
    if position_conflict(row, terms):
        return 0.0
    return _words_specificity(str((row.get("source_reference") or {}).get("text_reference") or ""), terms)


# ---------------------------------------------------------------------------
# Optional plans (generic brochures list extended plans a buyer may not have)
# ---------------------------------------------------------------------------

_OPTIONAL_RE = re.compile(r"\bextended\b|protection plan|\bplan\s*\d\b|\boptional\b", re.IGNORECASE)


def is_vehicle_specific(schema: dict) -> bool:
    """A VIN- or chassis-specific coverage list: every plan on it applies to this truck."""
    ac = (schema or {}).get("asset_context") or {}
    return bool(ac.get("vin") or ac.get("chassis_id"))


def is_optional_row(row: dict, schema: dict) -> bool:
    if is_vehicle_specific(schema):
        return False
    text = f"{row.get('coverage_id') or ''} {row.get('coverage_name') or ''} {row.get('warranty_type') or ''}"
    text = re.sub(r"[_\-]+", " ", text)  # ids may be extended_heater_... or extended-heater-...
    # The Kenworth "Extended Components Warranty: Major Components" quick-reference row is the
    # standard 24-month major-components coverage, not a purchased plan.
    if "major components" in text.lower():
        return False
    return bool(_OPTIONAL_RE.search(text))


# ---------------------------------------------------------------------------
# Exclusion passages (TE-2)
# ---------------------------------------------------------------------------

_EXCL_LINE_RE = re.compile(
    r"exclu|non-?warrant|not\s+covered|not\s+cover|does\s+not\s+(?:apply|include|cover)|"
    r"will\s+not\s+(?:cover|pay)|no\s+coverage|wear\s+and\s+tear|wear,\s*deterioration|"
    r"assumes\s+no\s+responsibility",
    re.IGNORECASE,
)
_EXCL_HEADING_RE = re.compile(
    r"^\s*(?:[#*\s]*)(exclusions?|what is not covered|what's not covered|non-?warrantable[^\n]{0,80}|"
    r"items not covered|limitations and exclusions)\s*:?\s*$|non-?warrantable components",
    re.IGNORECASE,
)


def _schema_exclusion_strings(schema: dict) -> list[str]:
    """Exclusion-like content from the extracted schema, read defensively (shape may change)."""
    out: list[str] = []

    def add(val, prefix=""):
        if isinstance(val, str) and val.strip():
            out.append((prefix + val.strip())[:600])
        elif isinstance(val, dict):
            txt = val.get("text") or val.get("title") or val.get("item") or val.get("description") or val.get("quote")
            if txt:
                add(str(txt), prefix)
        elif isinstance(val, list):
            for v in val[:80]:
                add(v, prefix)

    for key, val in (schema or {}).items():
        k = key.lower()
        if "exclu" in k or "non_warrant" in k or "nonwarrant" in k:
            add(val)
    for row in (schema or {}).get("coverage_components") or []:
        if not isinstance(row, dict):
            continue
        for key, val in row.items():
            k = key.lower()
            if "exclu" in k or "non_warrant" in k or k in ("notes", "conditions"):
                add(val, f"[{row.get('coverage_name') or row.get('coverage_id')}] ")
    return out


def exclusion_passages(doc_text: str, schema: dict, terms: dict[str, float],
                       max_chars: int = 14000) -> list[str]:
    """Passages of the warranty that state exclusions / non-warrantable items."""
    lines = [ln.strip() for ln in (doc_text or "").splitlines()]
    lines = [ln for ln in lines if ln]
    ranges: list[tuple[int, int, float]] = []
    for i, ln in enumerate(lines):
        heading = bool(_EXCL_HEADING_RE.search(ln)) and len(ln) < 160
        if heading:
            ranges.append((max(0, i - 1), min(len(lines), i + 45), 3.0))
        elif _EXCL_LINE_RE.search(ln):
            ranges.append((max(0, i - 1), min(len(lines), i + 2), 1.0))
    # merge overlapping ranges
    ranges.sort()
    merged: list[list] = []
    for a, b, w in ranges:
        if merged and a <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], b)
            merged[-1][2] = max(merged[-1][2], w)
        else:
            merged.append([a, b, w])
    passages: list[tuple[float, str]] = []
    for a, b, w in merged:
        text = "\n".join(lines[a:b])[:6000]
        toks = {_stem(t) for t in _tokens(text)}
        overlap = sum(weight for t, weight in terms.items() if any(_term_match(t, x) for x in toks))
        passages.append((w + overlap, text))
    for s in _schema_exclusion_strings(schema):
        passages.append((0.5, s))
    passages.sort(key=lambda x: -x[0])
    out: list[str] = []
    total = 0
    for _score, text in passages:
        if total + len(text) > max_chars:
            continue
        out.append(text)
        total += len(text)
    return out


_WEAR_WORDS_RE = re.compile(r"\b(worn|wore|wear|wearing|bald|thin|used up|wore out)\b", re.IGNORECASE)


def _quote_in_text(quote: str, haystack: str) -> bool:
    """The model's quote must really be in the warranty text (whitespace/case-insensitive)."""
    def norm(s):
        return re.sub(r"[^a-z0-9]+", " ", (s or "").lower()).strip()
    q = norm(quote)
    if len(q) < 4:
        return False
    return q in norm(haystack)


def _row_exclusion_text(row: dict) -> str:
    """Per-coverage exclusions attached by extraction (row["exclusions"]), as text."""
    parts: list[str] = []
    for item in row.get("exclusions") or []:
        if isinstance(item, str):
            parts.append(item)
        elif isinstance(item, dict):
            txt = item.get("text") or ", ".join(str(x) for x in item.get("items") or [])
            if txt:
                parts.append(str(txt))
    return (" | Exclusions: " + " ; ".join(parts)) if parts else ""


def check_exclusions_llm(reported_defect: str, interp: dict, rows: list[dict],
                         passages: list[str], llm, load_prompt) -> dict:
    """Ask the small model whether the warranty's OWN exclusions cover this problem.
    Returns {excluded, scope, coverage_ids, quote, reason, confidence} (excluded False on any doubt)."""
    none = {"excluded": False, "scope": None, "coverage_ids": [], "quote": None,
            "reason": None, "confidence": 0.0}
    if not passages and not rows:
        return none
    payload = {
        "reported_defect": reported_defect,
        "interpreted_component": interp.get("interpreted_component"),
        "interpreted_failure_type": interp.get("interpreted_failure_type"),
        "candidate_coverages": [
            {
                "coverage_id": r.get("coverage_id"),
                "coverage_name": r.get("coverage_name"),
                "coverage_text": (((r.get("source_reference") or {}).get("text_reference") or "")[:400]
                                  + _row_exclusion_text(r))[:900],
            }
            for r in rows
        ],
        "warranty_passages": [{"n": i + 1, "text": p} for i, p in enumerate(passages)],
    }
    try:
        out = llm.small_model_call(json.dumps(payload), load_prompt("defect_exclusion_check.txt"),
                                   stage="defect_exclusion", json_mode=True, timeout=25)
        j = json.loads(out or "{}")
    except Exception as exc:
        logger.warning("exclusion check failed: %s", exc)
        return none
    if not j.get("excluded"):
        return none
    quote = str(j.get("quote") or "").strip()[:300]
    haystack = "\n".join(passages) + "\n" + "\n".join(p["coverage_text"] for p in payload["candidate_coverages"])
    if not _quote_in_text(quote, haystack):
        logger.info("exclusion quote not found verbatim, ignoring: %r", quote[:120])
        return none
    # A wear exclusion only applies when the driver describes wear (a leaking seal is not wear).
    if re.search(r"\bwear\b", quote, re.IGNORECASE) and not interp.get("is_wear_or_consumable") \
            and not _WEAR_WORDS_RE.search(reported_defect or ""):
        logger.info("wear exclusion ignored: the problem does not describe wear")
        return none
    try:
        conf = max(0.0, min(1.0, float(j.get("confidence"))))
    except (TypeError, ValueError):
        conf = 0.0
    valid_ids = {str(r.get("coverage_id")) for r in rows}
    ids = [str(x) for x in (j.get("coverage_ids") or []) if str(x) in valid_ids]
    scope = "coverages" if (j.get("scope") == "coverages" and ids) else "all"
    return {"excluded": conf >= 0.75, "scope": scope, "coverage_ids": ids, "quote": quote,
            "reason": str(j.get("reason") or "")[:400], "confidence": round(conf, 2)}


def quote_page(quote: str, document_id: str | None) -> int | None:
    """Best-effort page of a quote, from the indexed chunk payloads."""
    if not quote or not document_id:
        return None
    try:
        from qdrant_client.models import FieldCondition, Filter, MatchAny, MatchValue
        from ..services.qdrant_service import USABLE_REPOSITORIES, QdrantService

        q = QdrantService()
        flt = Filter(must=[
            FieldCondition(key="repository", match=MatchAny(any=list(USABLE_REPOSITORIES))),
            FieldCondition(key="documentId", match=MatchValue(value=document_id)),
        ])
        points, _ = q.client.scroll(collection_name=q.collection, scroll_filter=flt, limit=500,
                                    with_payload=True, with_vectors=False)
        for pt in sorted(points, key=lambda p: (p.payload or {}).get("pageNumber") or 0):
            p = pt.payload or {}
            if _quote_in_text(quote, (p.get("chunkText") or "") + " " + (p.get("parentChunkText") or "")):
                return p.get("pageNumber")
    except Exception as exc:
        logger.debug("quote_page failed: %s", exc)
    return None


# ---------------------------------------------------------------------------
# Document-level mileage caps (TE-7)
# ---------------------------------------------------------------------------

_CAP_RE = re.compile(
    r"(?:warranty|coverage|contract)\s+(?:expires|ends|terminates|will\s+expire)\s+(?:at|when[^.]{0,40}?reaches)\s+"
    r"([0-9][0-9,]{4,})\s*(?:total\s+)?(?:miles|mi\b)",
    re.IGNORECASE,
)
_CLASS_RE = re.compile(r"\b(diesel\s+|gas\s+)?class\s*(\d)(?:\s*-\s*(\d))?", re.IGNORECASE)


def _schema_caps(schema: dict) -> list[dict]:
    """A cap field added by extraction, if present (names read defensively)."""
    caps: list[dict] = []
    appl = (schema or {}).get("applicability") or {}
    for src in (appl, schema or {}):
        for key in ("max_total_mileage", "max_total_miles", "total_mileage_cap", "mileage_cap",
                    "document_mileage_cap"):
            val = src.get(key)
            try:
                if val is not None:
                    caps.append({"value": int(str(val).replace(",", "")), "label": None,
                                 "quote": f"{key}: {val}"})
            except ValueError:
                pass
        for key in ("eligibility_caps", "document_caps", "document_limits", "caps"):
            for item in src.get(key) or []:
                if not isinstance(item, dict):
                    continue
                val = item.get("max_total_miles") or item.get("value") or item.get("mileage")
                kind = str(item.get("cap_type") or item.get("type") or item.get("kind") or "total_mileage").lower()
                # only a TOTAL odometer cap ends coverage; "mileage_at_enrollment" is a sales rule
                if val is None or "enrol" in kind or "age" in kind or \
                        not ("total" in kind or kind in ("mileage", "odometer")):
                    continue
                try:
                    caps.append({
                        "value": int(str(val).replace(",", "")),
                        "label": item.get("applies_to") or item.get("vehicle_class") or item.get("label"),
                        "quote": str(item.get("quote") or item.get("text") or f"{key}: {val}")[:300],
                    })
                except ValueError:
                    pass
    return caps


def find_mileage_caps(doc_text: str, schema: dict) -> list[dict]:
    caps = _schema_caps(schema)
    flat = re.sub(r"\s+", " ", doc_text or "")
    for m in _CAP_RE.finditer(flat):
        try:
            value = int(m.group(1).replace(",", ""))
        except ValueError:
            continue
        if value < 10000:
            continue
        before = flat[max(0, m.start() - 220): m.start()]
        classes = list(_CLASS_RE.finditer(before))
        label = None
        if classes:
            c = classes[-1]
            label = (c.group(1) or "").strip().lower() + (" " if c.group(1) else "") + f"class {c.group(2)}" + (f"-{c.group(3)}" if c.group(3) else "")
        start = max(0, m.start() - 120)
        quote = flat[start: m.end() + 1].strip()
        if classes:
            quote = flat[classes[-1].start(): m.end() + 1].strip()
        caps.append({"value": value, "label": label, "quote": quote[:300]})
    # de-duplicate by (value, label)
    seen = set()
    out = []
    for c in caps:
        k = (c["value"], c.get("label"))
        if k in seen:
            continue
        seen.add(k)
        out.append(c)
    return out


def _defect_class(text: str) -> tuple[str | None, str | None]:
    t = (text or "").lower()
    m = re.search(r"\bclass\s*(\d)\b", t)
    cls = m.group(1) if m else None
    if cls is None and re.search(r"\b(heavy[- ]duty|hd)\b", t):
        cls = "8"
    fuel = "gas" if re.search(r"\b(gas|gasoline|petrol)\b", t) else ("diesel" if "diesel" in t else None)
    return cls, fuel


def applicable_cap(caps: list[dict], defect_text: str) -> dict | None:
    """The cap for the driver's vehicle class; with no class stated, the LARGEST cap
    (anything above it is out under every class)."""
    if not caps:
        return None
    cls, fuel = _defect_class(defect_text)
    if cls:
        matches = []
        for c in caps:
            lab = (c.get("label") or "").lower()
            m = re.search(r"class (\d)(?:-(\d))?", lab)
            if not m:
                continue
            lo, hi = int(m.group(1)), int(m.group(2) or m.group(1))
            if lo <= int(cls) <= hi and (not fuel or fuel in lab or ("gas" not in lab and "diesel" not in lab)):
                matches.append(c)
        if matches:
            return max(matches, key=lambda c: c["value"])
    return max(caps, key=lambda c: c["value"])


# ---------------------------------------------------------------------------
# Wrong vehicle (TE-8)
# ---------------------------------------------------------------------------

_MAKES = {
    "kenworth": ["kenworth"],
    "peterbilt": ["peterbilt", "pete"],
    "freightliner": ["freightliner", "cascadia", "columbia", "coronado"],
    "volvo": ["volvo", "vnl", "vnr", "vnm", "vhd", "vah"],
    "mack": ["mack", "anthem", "pinnacle", "granite"],
    "international": ["international", "navistar", "prostar", "lonestar", "maxxforce"],
    "western star": ["western star", "westernstar"],
    "sterling": ["sterling"],
    "isuzu": ["isuzu"],
    "hino": ["hino"],
    "ford": ["ford"],
    "chevrolet": ["chevrolet", "chevy"],
    "gmc": ["gmc"],
    "ram": ["dodge ram"],
    "fuso": ["fuso", "mitsubishi fuso"],
    "autocar": ["autocar"],
}
_ENGINES = {
    "detroit": ["detroit", "dd13", "dd15", "dd16", "dd8", "dd5", "series 60"],
    "paccar": ["paccar mx", "mx-11", "mx-13", "mx11", "mx13", "px-7", "px-9", "px7", "px9", "paccar px"],
    "cummins": ["cummins", "isx", "x15", "x12", "isb", "isl", "ism"],
    "volvo": ["volvo d11", "volvo d13", "volvo d16", "d11", "d13", "d16"],
    "mack": ["mp7", "mp8", "mp10"],
    "navistar": ["maxxforce", "a26", "navistar n13"],
    "caterpillar": ["caterpillar", "cat c13", "cat c15", "c15", "c13"],
}


def _find_family(text: str, table: dict[str, list[str]]) -> set[str]:
    t = " " + re.sub(r"[^a-z0-9\- ]+", " ", (text or "").lower()) + " "
    found = set()
    for fam, aliases in table.items():
        for a in aliases:
            if re.search(r"(?<![a-z0-9])" + re.escape(a) + r"(?![a-z0-9])", t):
                found.add(fam)
                break
    return found


def vehicle_mismatch(reported_defect: str, interp: dict, schema: dict, doc: dict) -> dict | None:
    """A clear conflict between the truck described and the warranty chosen, else None."""
    mv = interp.get("mentioned_vehicle") if isinstance(interp.get("mentioned_vehicle"), dict) else {}
    defect_text = " ".join([reported_defect or "", str(mv.get("make") or ""), str(mv.get("model") or ""),
                            str(mv.get("engine") or "")])
    appl = (schema or {}).get("applicability") or {}
    ac = (schema or {}).get("asset_context") or {}
    doc_make_text = " ".join(str(x or "") for x in (appl.get("make"), ac.get("make"), doc.get("make"),
                                                     appl.get("manufacturer")))
    doc_makes = _find_family(doc_make_text, _MAKES)
    defect_makes = _find_family(defect_text, _MAKES)
    reasons = []
    doc_label = " ".join(str(x) for x in (doc.get("make") or appl.get("make") or ac.get("make"),
                                          doc.get("model") or ac.get("model")) if x).strip()
    if doc_makes and defect_makes and not (doc_makes & defect_makes):
        reasons.append(f"your description mentions a {', '.join(sorted(m.title() for m in defect_makes))} truck")

    # Engine: only when the warranty itself names engine brands.
    names = " ".join(
        f"{r.get('coverage_name') or ''} {(r.get('source_reference') or {}).get('text_reference') or ''}"
        for r in (schema or {}).get("coverage_components") or [] if isinstance(r, dict)
    )
    doc_engines = _find_family(names, _ENGINES)
    defect_engines = _find_family(defect_text, _ENGINES)
    if doc_engines and defect_engines and not (doc_engines & defect_engines):
        reasons.append(f"it mentions a {', '.join(sorted(e.title() for e in defect_engines))} engine, "
                       f"while this warranty's engine coverage is for {', '.join(sorted(e.upper() if e == 'paccar' else e.title() for e in doc_engines))} engines")
    if not reasons:
        return None
    return {"warranty_vehicle": doc_label or "a different vehicle", "reasons": reasons,
            "defect_makes": sorted(defect_makes), "defect_engines": sorted(defect_engines)}


# ---------------------------------------------------------------------------
# Headline verdict (deterministic)
# ---------------------------------------------------------------------------

_DECISION_RANK = {"COVERED": 3, "POSSIBLY_COVERED": 2, "INFORMATION_ONLY": 1, "NOT_COVERED": 0}


def _clause_sort_key(c: dict) -> tuple:
    return (-float(c.get("_spec") or 0), -float(c.get("_match_score") or 0), str(c.get("coverage_id") or ""))


def choose_headline(real: list[dict]) -> tuple[str, dict, str | None]:
    """Pick (decision, primary clause, conflict note) from the non-secondary clause results.

    1. Only the rows that name the failed part most precisely decide (a broad group row
       cannot outvote 'Wheel Seals').
    2. In that set, standard coverage decides before optional purchased plans.
    3. Any COVERED wins, then POSSIBLY_COVERED, else NOT_COVERED.
    4. If the deciding rows say NOT_COVERED but a broader row of the same system says
       covered, the answer is POSSIBLY_COVERED (conflict) for a human to confirm.
    """
    ordered = sorted(real, key=_clause_sort_key)
    top_spec = max(float(c.get("_spec") or 0) for c in ordered)
    top = [c for c in ordered if float(c.get("_spec") or 0) == top_spec]
    if top_spec >= 1.0 and all(c.get("_excluded") for c in top):
        # the rows that name the part exclude this problem; a broader row is not evidence
        return "NOT_COVERED", top[0], "excluded"
    ordered = [c for c in ordered if not c.get("_excluded")] or ordered
    top_spec = max(float(c.get("_spec") or 0) for c in ordered)
    pool = [c for c in ordered if float(c.get("_spec") or 0) == top_spec] if top_spec >= 1.0 else ordered
    standard = [c for c in pool if not c.get("_optional")]
    deciding = standard or pool

    for want in ("COVERED", "POSSIBLY_COVERED"):
        hits = [c for c in deciding if c["decision"] == want]
        if hits:
            if want == "COVERED" and not standard:
                # only an optional plan covers it: covered only if the driver bought that plan
                return "POSSIBLY_COVERED", hits[0], "optional_plan"
            return want, hits[0], None

    primary = deciding[0]
    others = [c for c in ordered if c not in deciding and not c.get("_excluded") and not c.get("_optional")
              and c["decision"] in ("COVERED", "POSSIBLY_COVERED")
              and not c.get("_pos_conflict")
              and c.get("_system") and c.get("_system") == primary.get("_system")]
    if others:
        return "POSSIBLY_COVERED", primary, "conflict:" + str(others[0].get("warranty_heading"))
    return "NOT_COVERED", primary, None


def calibrate_confidence(decision: str, primary: dict, real: list[dict], note: str | None,
                         exclusion: dict | None, mismatch: dict | None, cap_hit: bool) -> float:
    base = float(primary.get("context_confidence_score") or 0.6)
    if mismatch:
        return round(min(base, 0.4), 2)
    if exclusion and exclusion.get("excluded"):
        return round(min(0.95, max(0.7, float(exclusion.get("confidence") or 0.8))), 2)
    if cap_hit:
        return round(min(0.9, max(base, 0.8)), 2)
    if float(primary.get("_spec") or 0) < 1.0:
        base = min(base, 0.8)  # rests on a broad group row, not a row naming the part
    else:
        base = max(base, 0.6)  # the row names the part: not a weak match
    if note:  # conflicting clauses or optional plan only
        base = min(base, 0.6)
    disagree = {c["decision"] for c in real if not c.get("_excluded")
                and c.get("_system") == primary.get("_system")} - {primary["decision"]}
    if disagree and decision == primary["decision"]:
        base = min(base, 0.8)
    if decision == "POSSIBLY_COVERED":
        base = min(base, 0.75)  # "needs review" is never a near-certain verdict
    return round(max(0.05, min(base, 0.97)), 2)


# ---------------------------------------------------------------------------
# Used (second-hand) assets: does the maker's warranty pass to a later owner?
# ---------------------------------------------------------------------------

_SENT_SPLIT = re.compile(r"(?<=[.;:!?])\s+|\n{2,}")
_NOT_TRANSFERABLE = re.compile(
    r"\b(?:not|non)[- ]?transferable\b"
    r"|\bmay not be (?:transferred|assigned)\b"
    r"|\bdoes not transfer\b"
    r"|\b(?:original|first|initial)\s+(?:retail\s+|end\s+)?(?:purchaser|owner|buyer|customer)s?\s+only\b"
    r"|\bonly\s+(?:to|for|by)\s+the\s+(?:original|first|initial)\s+(?:retail\s+|end\s+)?(?:purchaser|owner|buyer|customer)\b"
    r"|\b(?:terminates?|ends|is void(?:ed)?|becomes void)\s+(?:upon|on|if|when)\s+(?:the\s+)?(?:sale|resale|transfer)\b",
    re.I)
_TRANSFERABLE = re.compile(
    r"\btransferr?(?:able|ed|s)?\s+to\s+(?:any\s+|a\s+|each\s+)?(?:subsequent|later|new|second|next)\s+(?:owner|purchaser|buyer)s?\b"
    r"|\b(?:subsequent|later|new|second)\s+(?:owner|purchaser|buyer)s?\b[^.]{0,80}\b(?:remainder|balance|unexpired)\b"
    r"|\b(?:remainder|balance|unexpired)\b[^.]{0,80}\b(?:subsequent|later|new|second)\s+(?:owner|purchaser|buyer)s?\b"
    r"|\bis transferable\b",
    re.I)
_TRANSFER_CONDITION = re.compile(
    r"\b(?:fee|charge|register|registration|registered|notify|notification|notice|application|apply|form|"
    r"inspection|inspected|approval|approved|within\s+\d+\s+days)\b", re.I)


def transfer_status(doc_text: str) -> dict:
    """What the warranty's own words say about a later owner.
    status: "not_transferable" | "conditional" | "transferable" | None (nothing said);
    quote: the sentence that says it."""
    if not doc_text:
        return {"status": None, "quote": None}
    sentences = [s.strip() for s in _SENT_SPLIT.split(doc_text) if s and len(s.strip()) > 15]
    deny = [s for s in sentences if _NOT_TRANSFERABLE.search(s)]
    allow = [s for s in sentences if _TRANSFERABLE.search(s) and not _NOT_TRANSFERABLE.search(s)]
    if allow:
        free = re.compile(r"\b(?:at\s+)?no\s+(?:extra\s+)?(?:charge|cost|fee)\b|\bfree\s+of\s+charge\b|\bwithout\s+(?:any\s+)?(?:charge|fee|cost)\b", re.I)
        cond = [s for s in allow if _TRANSFER_CONDITION.search(free.sub(" ", s))]
        if cond:
            return {"status": "conditional", "quote": cond[0][:400]}
        if deny:
            # Both said (e.g. "transferable to later owners, except the X plan, which is not"): a person decides.
            return {"status": "conditional", "quote": deny[0][:400]}
        return {"status": "transferable", "quote": allow[0][:400]}
    if deny:
        return {"status": "not_transferable", "quote": deny[0][:400]}
    return {"status": None, "quote": None}
