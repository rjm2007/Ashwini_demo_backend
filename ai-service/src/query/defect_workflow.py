"""Defect → match → disambiguate → eligibility → decision workflow."""

from __future__ import annotations

import json
import logging
import re
from datetime import datetime
import uuid
import time
from pathlib import Path

from sqlalchemy import text

from .coverage_decider import compute_clause_eligibility, decide_one_clause
from .defect_classifier import classify_defect, interpret_defect, _parse_json, _load_prompt
from .defect_matcher import match_coverage_rows
from .document_resolver import resolve_documents_by_make_model_year
from .retriever import retrieve_chunks
from ..database import SessionLocal
from ..services.llm_service import LlmService
from .reasoner import _strip_citation_urls
from . import defect_rules as rules
from ..services.cost_tracker import set_cost_tags
import contextvars
from concurrent.futures import ThreadPoolExecutor

logger = logging.getLogger(__name__)

_LIST_RE = re.compile(
    r"\b(list|show|all)\b.*\b(coverage|coverages|components|warranties)\b", re.IGNORECASE
)
_CODE_RE = re.compile(r"\b([A-Z]{1,3}\d{1,4}[A-Z]?)\b")
_DEFECT_RE = re.compile(
    r"\b(broken|leak|noise|failed|failure|defect|issue|problem|hard to|won'?t|doesn'?t|overheat|sluggish)\b",
    re.IGNORECASE,
)

_COVERAGE_Q_RE = re.compile(
    r"\b(covered|cover|coverage|coverages|warrant(y|ies)|how long|limit|limits|deductible|"
    r"excluded|exclusions?|eligible|reimburs\w*|what is|what are|is there|are there|does the)\b",
    re.IGNORECASE,
)

# Words that signal the user is CONTINUING a previous defect question rather than starting a new one.
_FOLLOWUP_RE = re.compile(
    r"\b(now|again|check|recheck|re-?check|covered|is it|are we|what about|filled|added|"
    r"updated|entered|provided|yes|please check|the same|this|it|asked|meant|wrong|"
    r"instead|not that|that one|i did|done)\b",
    re.IGNORECASE,
)

def _looks_like_defect(text: str) -> bool:
    """A message is a fresh defect if it names a symptom or component."""
    t = (text or "").lower()
    if _DEFECT_RE.search(t):
        return True
    for w in ("engine", "transmission", "brake", "air condition", "ac ", "a/c", "frame",
              "cab", "axle", "driveline", "clutch", "exhaust", "aftertreatment", "cooling",
              "leak", "overheat", "knock", "noise", "crack", "worn", "damage", "not working",
              "not functioning", "not cooling", "won't", "wont", "doesn't", "stuck", "frozen",
              "steering", "steer", "stering", "steerin", "suspension", "alignment", "tie rod",
              "knuckle", "ball joint", "wheel bearing", "shock", "strut", "smoke", "vibration",
              "grinding", "rattle", "leaking", "hard to turn", "not turning", "differential"):
        if w in t:
            return True
    return False

def _recall_last_defect(conversation_history: list[dict]) -> str | None:
    """Scan history backwards for the most recent USER message that was a real defect."""
    for item in reversed(conversation_history or []):
        if (item.get("role") or "") != "user":
            continue
        content = item.get("content") or ""
        # skip our own follow-up echoes and selection messages
        if content.lower().startswith("selected coverage"):
            continue
        if _looks_like_defect(content):
            return content
    return None

def _is_followup_continuation(question: str, intent: str) -> bool:
    """True when the user is continuing a prior defect (not starting a new one)."""
    if _looks_like_defect(question):
        return False   # it's a fresh defect; handle normally
    if intent in ("followup_clarification", "warranty_coverage", "ambiguous"):
        return bool(_FOLLOWUP_RE.search(question or ""))
    return bool(_FOLLOWUP_RE.search(question or ""))

def _collect_rows(docs: list[dict]) -> list[dict]:
    rows: list[dict] = []
    for doc in docs:
        for row in (doc.get("master_schema") or {}).get("coverage_components") or []:
            item = dict(row)
            item["_documentId"] = doc["documentId"]
            rows.append(item)
    return rows

def _period_label(row: dict) -> str | None:
    period = row.get("coverage_period") or {}
    parts: list[str] = []
    if period.get("duration_months") is not None:
        parts.append(f"{period['duration_months']} months")
    elif period.get("duration_text"):
        parts.append(str(period["duration_text"]).split("/")[0].strip())
    if period.get("mileage_unit") == "unlimited":
        parts.append("Unlimited miles")
    elif period.get("mileage_limit") is not None:
        unit = period.get("mileage_unit") or "miles"
        parts.append(f"{int(period['mileage_limit']):,} {unit}")
    return " / ".join(parts) if parts else None

def _eligibility_hint(row: dict) -> str | None:
    period = row.get("coverage_period") or {}
    need: list[str] = []
    if period.get("duration_months") is not None:
        need.append("purchase date")
    if period.get("mileage_limit") is not None:
        need.append("current mileage")
    if not need:
        return "No date or mileage needed."
    return f"To determine active coverage, provide {' and '.join(need)}."

def _load_doc_exclusions(document_id: str | None) -> tuple[list[dict], list[dict]]:
    if not document_id:
        return [], []
    try:
        with SessionLocal() as session:
            row = session.execute(
                text("SELECT master_schema_json FROM documents WHERE id = :id"),
                {"id": document_id},
            ).first()
        if not row or not row[0]:
            return [], []
        schema = row[0] if isinstance(row[0], dict) else json.loads(row[0])
        return (
            list(schema.get("general_exclusions") or [])[:5],
            list(schema.get("general_conditions") or [])[:5],
        )
    except Exception as exc:
        logger.warning("Failed to load exclusions for %s: %s", document_id, exc)
        return [], []

def _document_name(document_id: str | None) -> str | None:
    if not document_id:
        return None
    try:
        with SessionLocal() as session:
            row = session.execute(
                text("SELECT master_schema_json, filename FROM documents WHERE id = :id"),
                {"id": document_id},
            ).first()
        if not row:
            return None
        schema = row[0] if isinstance(row[0], dict) else json.loads(row[0] or "{}")
        filename = row[1]
        return schema.get("warranty_program", {}).get("program_name") or filename
    except Exception as exc:
        logger.warning("Failed to load document name for %s: %s", document_id, exc)
        return None

def handle_list_coverage(context: dict, document_id: str | None) -> dict:
    docs = resolve_documents_by_make_model_year(
        context.get("make"),
        context.get("model"),
        context.get("year"),
        document_id=document_id,
    )
    rows = _collect_rows(docs)
    items = []
    for r in rows:
        items.append(
            {
                "coverage_id": r.get("coverage_id"),
                "coverage_name": r.get("coverage_name"),
                "coverage_type": r.get("coverage_type"),
                "coverage_period": r.get("coverage_period"),
                "period_label": _period_label(r),
                "eligibility_hint": _eligibility_hint(r),
                "limit_of_liability": r.get("limit_of_liability"),
                "documentId": r.get("_documentId"),
            }
        )
    def _format_period(it: dict) -> str:
        label = it.get("period_label")
        if isinstance(label, str) and label.strip() and label.strip().lower() != "none":
            return label.strip()
        period = it.get("coverage_period")
        if isinstance(period, dict):
            text = period.get("duration_text")
            if isinstance(text, str) and text.strip():
                return text.strip()
            parts = []
            months = period.get("duration_months")
            if months:
                parts.append(f"{months} months")
            miles = period.get("mileage_limit")
            if miles:
                unit = period.get("mileage_unit") or "miles"
                parts.append(f"{miles:,} {unit}")
            if parts:
                return " / ".join(parts)
        return ""

    if items:
        lines = [f"This warranty includes **{len(items)}** covered components:", ""]
        for it in items:
            cid = it.get("coverage_id") or "—"
            name = it.get("coverage_name") or "Unnamed coverage"
            period = _format_period(it)
            period_text = f" — {period}" if period else ""
            lines.append(f"- **{cid}** {name}{period_text}")
        list_answer = "\n".join(lines)
    else:
        list_answer = "I couldn't find any coverage rows for this document."

    return {
        "responseType": "coverage_list",
        "coverages": items,
        "answer": list_answer,
        "evidence": [],
        "confidence": 0.9,
        "filters": {},
        "context": context,
    }

def handle_coverage_lookup(question: str, context: dict, document_id: str | None) -> dict | None:
    codes = _CODE_RE.findall(question or "")
    if not codes:
        return None
    code = codes[0]
    docs = resolve_documents_by_make_model_year(
        context.get("make"),
        context.get("model"),
        context.get("year"),
        document_id=document_id,
    )
    rows = [r for r in _collect_rows(docs) if str(r.get("coverage_id")).upper() == code.upper()]
    if not rows:
        # Not a real coverage code for this vehicle (often a false-positive token such as a model
        # number). Fall through to the defect / retrieval path instead of dead-ending the user.
        return None
    row = rows[0]
    period = row.get("coverage_period") or {}
    answer = (
        f"{row.get('coverage_name')} ({code}): "
        f"{period.get('duration_text') or 'see document for period details'}."
    )
    return {
        "responseType": "answer",
        "answer": answer,
        "coverage": row,
        "evidence": [],
        "confidence": 0.85,
        "filters": {"coverage_id": code},
        "context": context,
    }

def answer_followup_question(
    question: str,
    active_defect: str,
    last_result: dict,
    conversation_history: list[dict] | None,
) -> dict:
    """A follow-up QUESTION about an existing defect verdict ("explain in detail", "why is it
    expired", "what does U06A mean") — answered conversationally using the result that was
    already computed, without re-running matching/eligibility/retrieval from scratch. This is
    what makes "explain in detail" actually explain, instead of replaying the same card."""
    llm = LlmService()
    history_text = "\n".join(
        f"{m.get('role')}: {m.get('content')}" for m in (conversation_history or [])[-6:]
    )
    payload = json.dumps({
        "reported_defect": active_defect,
        "prior_result": last_result,
        "recent_conversation": history_text,
        "follow_up_question": question,
    })
    out = llm.small_model_call(payload, _load_prompt("defect_followup.txt"), stage="defect_followup", json_mode=True)
    j = _parse_json(out) or {}
    answer = j.get("answer") or "I don't have anything more to add on that — try asking about a specific coverage by name."
    answer = _strip_citation_urls(answer)
    return {
        "responseType": "answer",
        "answer": answer,
        "evidence": [],
        "confidence": 0.7,
        "filters": {},
        "context": {"activeDefect": active_defect, "lastResult": last_result},
    }

def answer_defect_thread(
    question: str,
    document_id: str,
    context: dict | None,
    conversation_history: list[dict],
    defect_id: str | None = None,
    user_id: str | None = None,
) -> dict:
    context = context or {}
    # Cost attribution (TE-4/DB-8): every LLM/embedding cost in this request is tagged with the
    # defect and the driver. The backend sends them in the body (or, failing that, the context).
    set_cost_tags(
        defect_id=defect_id or context.get("defectId") or context.get("defect_id"),
        user_id=user_id or context.get("userId") or context.get("user_id"),
    )
    target = question
    if not _looks_like_defect(question):
        active = context.get("activeDefect") or _recall_last_defect(conversation_history)
        if active:
            last_result = context.get("lastResult")
            if last_result:
                return answer_followup_question(question, active, last_result, conversation_history)
            target = active
    return handle_defect_workflow(target, context, document_id, conversation_history)

def route_specialized_query(
    question: str,
    context: dict | None,
    document_id: str | None,
    conversation_history: list[dict],
    intent: str,
    classification: dict | None = None,
) -> dict | None:
    context = context or {}
    classification = classification or {}

    # Defect handling moved to Defect tab

    if (question or "").strip().lower().startswith("/defect"):
        return {
            "responseType": "answer",
            "answer": "ℹ️ **Defect routing has moved.** To evaluate a specific defect against this warranty, please use the **Defects** tab in the sidebar.",
            "evidence": [],
            "confidence": 0.99,
            "filters": {},
            "context": context
        }

    if intent == "list_coverage" or _LIST_RE.search(question or ""):
        return handle_list_coverage(context, document_id)
    if _CODE_RE.search(question or ""):
        lookup = handle_coverage_lookup(question, context, document_id)
        if lookup:
            return lookup
            
    # Only a bare symptom report ("my engine is leaking oil") is redirected to the
    # Defects tab. Questions about coverage, limits, deductibles or exclusions go to
    # retrieval even when they name a part or the word "failure".
    if _COVERAGE_Q_RE.search(question or ""):
        return None
    if intent == "defect_report" or (classification.get("confidence", 1.0) < 0.6 and _DEFECT_RE.search(question or "")):
        return {
            "responseType": "answer",
            "answer": "ℹ️ **Defect routing has moved.** To evaluate a specific defect against this warranty, please use the **Defects** tab in the sidebar.",
            "evidence": [],
            "confidence": 0.99,
            "filters": {},
            "context": context
        }
    return None


def _is_secondary_row(r):
    """Towing / roadside / rental / info-only / administrative are benefits, not component coverage."""
    ct = str(r.get("coverage_type") or "").lower()
    sys = str((r.get("coverage_hierarchy") or {}).get("system") or "").lower()
    name = str(r.get("coverage_name") or "").lower()
    if ct in ("towing", "information only", "roadside", "rental"):
        return True
    if sys == "administrative":
        return True
    if any(w in name for w in ("towing", "roadside", "rental", "trip interruption", "info only")):
        return True
    return False

def _is_secondary_result(c):
    ct = str(c.get("coverage_type") or "").lower()
    name = str(c.get("warranty_heading") or "").lower()
    return ct in ("towing", "information only", "roadside", "rental") or any(
        w in name for w in ("towing", "roadside", "rental", "trip interruption", "info only")
    )

def _name_fallback_match(reported_defect, interp, all_rows):
    """Safety net when the hierarchy match finds nothing (e.g. air conditioning).
    Matches a coverage row by the SYSTEM the defect clearly belongs to."""
    text = " ".join([
        str(reported_defect or ""),
        str(interp.get("interpreted_component") or ""),
        str(interp.get("defect_category") or ""),
    ]).lower()
    SYS_SYNONYMS = {
        "hvac": ["air condition", "a/c", "hvac", "cooling", "heater", "freon", "climate", "ac sealed"],
        "powertrain": ["engine", "transmission", "motor", "gear", "clutch", "driveline", "axle", "differential", "water pump"],
        "chassis": ["brake", "frame", "crossmember", "suspension", "steering"],
        "emission": ["emission", "aftertreatment", "dpf", "def", "exhaust", "scr", "egr"],
        "cab": ["cab", "corrosion", "cab structure"],
        "electrical": ["battery", "alternator", "starter", "charging", "wiring"],
    }
    wanted = {sys for sys, kws in SYS_SYNONYMS.items() if any(k in text for k in kws)}
    if not wanted:
        return []
    out = []
    for r in all_rows:
        sys = str((r.get("coverage_hierarchy") or {}).get("system") or "").lower()
        ct = str(r.get("coverage_type") or "").lower()
        if sys in wanted or ct in wanted:
            rr = dict(r)
            rr["_match_score"] = 0.5
            out.append(rr)
    # real coverage first, secondary last
    out.sort(key=lambda r: (_is_secondary_row(r), -(r.get("_match_score") or 0.0)))
    return out[:3]


def _request_id():
    import datetime, random
    return "WRG-" + datetime.date.today().strftime("%Y%m%d") + "-" + str(random.randint(0, 999999)).zfill(6)

def _check_exclusions(interp, doc_exclusions):
    """Score the defect against exclusions. Wear/accident always strong even without an exclusions section."""
    results = []
    strong = False
    # Extractors return exclusions as dicts ({title, page}) or as plain strings.
    doc_exclusions = [
        e if isinstance(e, dict) else {"title": str(e), "page": None}
        for e in (doc_exclusions or []) if e
    ]
    if interp.get("is_wear_or_consumable"):
        strong = True
        title = next((e.get("title") for e in (doc_exclusions or []) if "wear" in (e.get("title", "").lower())), "Normal Wear Items")
        page = next((e.get("page") for e in (doc_exclusions or []) if "wear" in (e.get("title", "").lower())), None)
        results.append({"warranty_heading": title, "page_number": page, "exclusion_confidence_score": 0.95,
                        "exclusion_result": "Strong exclusion found",
                        "explanation": "The reported part is a wear/consumable item and is excluded when replacement is due to normal wear."})
    elif interp.get("is_accident_or_misuse"):
        strong = True
        title = next((e.get("title") for e in (doc_exclusions or []) if any(w in (e.get("title", "").lower()) for w in ("accident", "misuse", "collision", "abuse"))), "Accident & Misuse")
        page = next((e.get("page") for e in (doc_exclusions or []) if any(w in (e.get("title", "").lower()) for w in ("accident", "misuse", "collision", "abuse"))), None)
        results.append({"warranty_heading": title, "page_number": page, "exclusion_confidence_score": 0.92,
                        "exclusion_result": "Strong exclusion found",
                        "explanation": "The failure appears to result from accident or misuse, which warranty excludes."})
    else:
        title = (doc_exclusions or [{}])[0].get("title", "General Warranty Exclusions") if doc_exclusions else "General Warranty Exclusions"
        page = (doc_exclusions or [{}])[0].get("page") if doc_exclusions else None
        results.append({"warranty_heading": title, "page_number": page, "exclusion_confidence_score": 0.4,
                        "exclusion_result": "No strong exclusion found",
                        "explanation": "No clear indication of abuse, lack of maintenance, accident damage, or non-OEM modification."})
    return {"exclusions_checked": results, "strong_exclusion": strong}

def _fmt_date(s):
    try:
        import datetime
        return datetime.date.fromisoformat(s).strftime("%B %d, %Y")
    except Exception:
        return s

def _clause_explanation(decision, row, elig, interp_public, confidence=None):
    name = row.get("coverage_name")
    if decision == "POSSIBLY_COVERED" and confidence is not None and confidence < 0.5:
        return (f"This might fall under your {name} coverage, but the warranty wording is not a clear "
                "match for your problem, so the maker decides. Ask your dealer to check.")
    if decision == "INFORMATION_ONLY":
        return f"Relates to your {name} coverage. Add the truck's purchase date and current mileage in the fields above the chat box, then ask again to check it."
    if decision == "COVERED":
        return f"Covered under your {name} coverage — your truck is within the limits."
    if decision == "POSSIBLY_COVERED":
        return f"Matches your {name} coverage, but your truck is outside the time or mileage limit, so it needs a quick review."
    # Say the concrete reason, not "either ... or ... or".
    e = elig if isinstance(elig, dict) else {}
    ml, cur = e.get("warranty_mileage_limit"), e.get("current_mileage")
    if e.get("mileage_eligible") is False and ml is not None and cur is not None:
        return (f"Not covered: your {name} coverage ends at {int(ml):,} miles and your truck is at "
                f"{int(cur):,} miles.")
    if e.get("time_eligible") is False:
        end = e.get("warranty_expiration_date")
        return (f"Not covered: your {name} coverage ran out on {_fmt_date(end)}." if end
                else f"Not covered: your truck is past the time limit of your {name} coverage.")
    if e.get("mileage_eligible") is False:
        return f"Not covered: your truck is over the mileage limit of your {name} coverage."
    return f"Your {name} coverage does not name this part, so it does not cover this problem."

def _confidence_word(score):
    if score is None:
        return "possible match"
    if score >= 0.85:
        return "strong match"
    if score >= 0.65:
        return "likely match"
    return "possible match"

def _verdict_header(decision):
    return {
        "COVERED": "✅ **Covered**",
        "POSSIBLY_COVERED": "⚠️ **Possibly Covered — Ask Your Dealer**",
        "NOT_COVERED": "❌ **Not Covered**",
        "INFORMATION_ONLY": "ℹ️ **We need a bit more information**",
    }.get(decision, "ℹ️ **Result**")

def _limits_phrase(e):
    dm = e.get("duration_months")
    ml = e.get("warranty_mileage_limit")
    parts = []
    if dm is not None:
        parts.append(f"up to {dm} months")
    if ml is not None:
        parts.append(f"{int(ml):,} miles")
    if not parts:
        return "no time or mileage limit"
    s = " and ".join(parts)
    if e.get("warranty_expiration_date"):
        s += f" (your coverage runs out {_fmt_date(e['warranty_expiration_date'])})"
    return s

def _truck_status_phrase(e):
    bits = []
    if e.get("purchase_date") and e.get("plan_start"):
        bits.append(f"covered by a plan that started {_fmt_date(e['purchase_date'])}")
    elif e.get("purchase_date") and e.get("in_service"):
        bits.append(f"first sold new on {_fmt_date(e['purchase_date'])} (bought used)")
    elif e.get("purchase_date"):
        bits.append(f"purchased {_fmt_date(e['purchase_date'])}")
    if e.get("current_mileage") is not None:
        bits.append(f"now at {int(e['current_mileage']):,} miles")
    if not bits:
        return None
    status = []
    if e.get("time_eligible") is True:
        status.append("within the time limit")
    elif e.get("time_eligible") is False:
        status.append("past the time limit")
    if e.get("mileage_eligible") is True:
        status.append("within the mileage limit")
    elif e.get("mileage_eligible") is False:
        status.append("over the mileage limit")
    tail = (" — " + ", ".join(status)) if status else ""
    return ", ".join(bits) + tail

def _why_possible(e):
    te, me = e.get("time_eligible"), e.get("mileage_eligible")
    if te is False and me is False:
        return "your truck is past both the time and mileage limits"
    if te is False:
        return "your truck is past the time limit"
    if me is False:
        return "your truck is over the mileage limit"
    return "we could not fully confirm eligibility"

def _clause_context(reported_defect, row, document_id, llm):
    """Build the plain-language summary + why_matched + confidence for ONE clause."""
    chunks = retrieve_chunks(
        f"{row.get('coverage_name')} {reported_defect}",
        {"documentId": document_id, "coverage_id": row.get("coverage_id")},
        list_mode=False,
    )
    top = (chunks or [{}])[0].get("payload", {}) if chunks else {}
    out = llm.small_model_call(
        __import__("json").dumps({
            "reported_defect": reported_defect,
            "warranty_heading": row.get("coverage_name"),
            "coverage_area": " > ".join(str(v) for v in (
                (row.get("coverage_hierarchy") or {}).get("system"),
                (row.get("coverage_hierarchy") or {}).get("subsystem"),
                (row.get("coverage_hierarchy") or {}).get("component_group"),
            ) if v),
            "chunk_text": top.get("chunkText") or top.get("text") or (row.get("source_reference") or {}).get("text_reference", ""),
        }),
        _load_prompt("context_why_matched.txt"),
        stage="why_matched",
        timeout=_SHORT_CALL_TIMEOUT_S,
    )
    j = _parse_json(out)
    conf = j.get("context_confidence_score")
    if conf is None:
        conf = row.get("_match_score") or 0.6
    return {
        "page_number": (row.get("source_reference") or {}).get("page") or top.get("page"),
        "chunk_id": top.get("chunk_id") or f"{document_id}-CHUNK-{str(row.get('coverage_id'))}",
        "matched_context_summary": j.get("matched_context_summary", ""),
        "why_matched": j.get("why_matched", ""),
        "context_confidence_score": round(float(conf), 2),
    }

def _clause_quote(row: dict) -> str:
    """The clause's own words from the PDF (not the AI's summary), trimmed for display."""
    ref = row.get("source_reference") or {}
    text = ref.get("text_reference") or row.get("coverage_name_raw") or row.get("coverage_name") or ""
    text = " ".join(str(text).split())
    return text[:400]




# ---------------------------------------------------------------------------
# Defect verdict
# ---------------------------------------------------------------------------

_DEFECT_POOL = ThreadPoolExecutor(max_workers=32, thread_name_prefix="defect")  # I/O-bound (OpenAI, Qdrant)
# Per-request timeout for the short per-clause LLM calls (a hung request is retried, max 2x).
_SHORT_CALL_TIMEOUT_S = float(__import__("os").environ.get("DEFECT_SHORT_CALL_TIMEOUT_SECONDS", "15"))
# Total wait for the parallel exclusion + why_matched calls (env override).
_PARALLEL_BUDGET_S = float(__import__("os").environ.get("DEFECT_PARALLEL_BUDGET_SECONDS", "45"))
_MAX_CLAUSES = 4


def _submit(fn, *args, **kwargs):
    """Run in the pool with this request's contextvars (cost totals and cost tags)."""
    ctx = contextvars.copy_context()
    return _DEFECT_POOL.submit(ctx.run, fn, *args, **kwargs)


def _row_group(row: dict) -> str:
    h = row.get("coverage_hierarchy") or {}
    grp = str(h.get("component_group") or "").strip().lower()
    return f"{str(h.get('system') or '').lower()}/{grp}" if grp else ""


def _row_system(row: dict) -> str:
    h = row.get("coverage_hierarchy") or {}
    return f"{str(h.get('system') or '').lower()}/{str(h.get('subsystem') or '').lower()}"


def _add_specific_rows(matched: list[dict], all_rows: list[dict], terms: dict, interp: dict) -> list[dict]:
    """Rows whose NAME names the failed part join the candidates even when the hierarchy
    matcher ranked a broad group instead (e.g. 'Gaskets and Wheel Seals' vs 'Rear Axle')."""
    have = {str(r.get("coverage_id")) for r in matched}
    best_matched = max([rules.name_specificity(r, terms) for r in matched] or [0.0])
    systems = {str(t.get("system") or "").lower() for t in (interp.get("candidate_targets") or [])}
    out = list(matched)
    for r in all_rows:
        if str(r.get("coverage_id")) in have or _is_secondary_row(r):
            continue
        spec = rules.name_specificity(r, terms)
        if spec < 1.0:
            continue
        sys_ok = str((r.get("coverage_hierarchy") or {}).get("system") or "").lower() in systems
        if spec >= 2.0 or spec > best_matched or (sys_ok and spec >= best_matched):
            rr = dict(r)
            rr["_match_score"] = 0.5
            out.append(rr)
            have.add(str(r.get("coverage_id")))
    # No candidate NAMES the part (e.g. only a system-level 'Engine' row for a starter motor):
    # a broad row whose TEXT lists the part ("Basic: ... alternator and starter motor") joins.
    if max([rules.name_specificity(r, terms) for r in out] or [0.0]) < 1.0:
        for r in all_rows:
            if str(r.get("coverage_id")) in have or _is_secondary_row(r):
                continue
            if rules.text_specificity(r, terms) >= 1.0:
                rr = dict(r)
                rr["_match_score"] = 0.45
                out.append(rr)
                have.add(str(r.get("coverage_id")))
    return out


_VAGUE_RE = re.compile(r"\b(unidentified|unspecified|unknown|undetermined|general|unclear)\b", re.I)


def _is_vague(interp: dict) -> bool:
    """The interpreter could not tie the problem to a part."""
    comp = str(interp.get("interpreted_component") or "").strip()
    targets = interp.get("candidate_targets") or []
    top = max([float((t or {}).get("confidence") or 0) for t in targets] or [0.0])
    return (not comp or bool(_VAGUE_RE.search(comp))) and top < 0.35


def _text_fallback_match(all_rows: list[dict], terms: dict) -> list[dict]:
    """Last resort before 'part not listed': rows whose own TEXT names the failed part
    (a broad 'Basic Coverage' row listing 'alternator and starter motor'). The clause
    decider still reads the row text, so a row that names the part only to exclude it
    is decided as such."""
    scored = []
    for r in all_rows:
        if _is_secondary_row(r):
            continue
        spec = rules.text_specificity(r, terms)
        if spec >= 1.0:
            rr = dict(r)
            rr["_match_score"] = 0.4
            scored.append((spec, rr))
    scored.sort(key=lambda x: -x[0])
    return [rr for _, rr in scored[:3]]


def _excl_entry(result: str, score: float, explanation: str, heading: str | None = None,
                page=None, quote: str | None = None) -> dict:
    return {"warranty_heading": heading or "Warranty exclusions", "page_number": page,
            "exclusion_confidence_score": round(float(score), 2), "exclusion_result": result,
            "explanation": explanation, "quote": quote}


def _mismatch_sentence(mm: dict) -> str:
    return (f"This warranty is for **{mm['warranty_vehicle']}**, but " + " and ".join(mm["reasons"]) +
            ". Please check you picked the warranty for your truck. If you did, a warranty reviewer will confirm.")


def _verdict_message(decision, primary, real, component, note, exclusion, mismatch, cap, info_only, used=None):
    lines = [_verdict_header(decision), ""]
    heading = primary.get("warranty_heading") if primary else None
    # "Engine Coverage" + " coverage" read as "Engine Coverage coverage": add the word only
    # when the heading does not already end with it.
    h_low = str(heading or "").strip().lower()
    heading_cov = f"**{heading}**" if h_low.endswith(("coverage", "warranty", "plan", "protection")) else f"**{heading}** coverage"
    heading_plan = f"**{heading}**" if h_low.endswith(("plan", "coverage", "warranty", "protection")) else f"**{heading}** plan"
    if mismatch:
        lines.append("⚠️ **Wrong vehicle?** " + _mismatch_sentence(mismatch))
        lines.append("")
    if info_only and not mismatch:
        lines.append(
            f"Your **{component}** problem looks like it falls under your {heading_cov}. "
            "To tell you for sure, add the truck's **purchase date** and **current mileage**, then ask again."
        )
        return "\n".join(lines)
    if used and used.get("kind") == "not_transferable":
        lines.append(f"Unfortunately, your **{component}** problem is **not covered**: this truck was bought used, "
                     "and the maker's warranty covers only the first owner.")
        lines.append("")
        lines.append(f"> \"{used.get('quote')}\"")
        lines.append("")
        lines.append("If the warranty was transferred to you in writing, ask your dealer to check.")
        return "\n".join(lines)
    if used and used.get("kind") == "conditional":
        lines.append(f"Your **{component}** problem falls under your {heading_cov}, but this truck was bought used and "
                     "the maker's warranty passes to a later owner only under a condition:")
        lines.append("")
        lines.append(f"> \"{used.get('quote')}\"")
        lines.append("")
        lines.append("Ask your dealer whether the warranty was transferred to you.")
    elif used and used.get("kind") == "no_in_service":
        lines.append(f"Your **{component}** problem falls under your {heading_cov}, but this truck was bought used. "
                     "The maker's warranty starts when the truck was first sold new, which may be before you bought it, "
                     "so it may end sooner. Add the truck's original in-service date (on the first sale papers or the "
                     "warranty registration) for an exact answer.")
    elif exclusion:
        lines.append(f"Unfortunately, your **{component}** problem is **not covered**: the warranty excludes it.")
        lines.append("")
        lines.append(f"> \"{exclusion['quote']}\"")
        if exclusion.get("reason"):
            lines.append("")
            lines.append(exclusion["reason"])
    elif cap:
        lines.append(f"Unfortunately, your **{component}** problem is **not covered**: this warranty ends at "
                     f"**{int(cap['value']):,} total miles** and your truck is at "
                     f"{int(primary['asset_eligibility'].get('current_mileage') or 0):,} miles.")
        lines.append("")
        lines.append(f"> \"{cap['quote']}\"")
    elif primary is None or note == "not_listed":
        lines.append(f"This warranty does not list your **{component}** problem among the parts it covers. "
                     "If you believe it should be covered, a warranty reviewer can take a closer look.")
        return "\n".join(lines)
    elif decision == "COVERED":
        lines.append(f"Good news — your **{component}** problem is **covered** under your {heading_cov}.")
    elif decision == "POSSIBLY_COVERED" and note == "optional_plan":
        lines.append(f"Your **{component}** problem is covered by the {heading_plan}, which is an optional "
                     "plan. It is covered only if this truck has that plan, so a reviewer should confirm.")
    elif decision == "POSSIBLY_COVERED" and note and note.startswith("conflict:"):
        lines.append(f"The coverage that names your **{component}** (**{heading}**) does not cover it any more, "
                     f"but the broader **{note.split(':', 1)[1]}** coverage might. Ask your dealer to claim it under that "
                     "coverage; the maker decides.")
    elif decision == "POSSIBLY_COVERED" and primary.get("_unnamed"):
        lines.append(f"Your **{component}** problem may fall under your {heading_cov}, but that coverage "
                     "does not name this part, so the maker decides. Ask your dealer to check it.")
    elif decision == "POSSIBLY_COVERED":
        lines.append(f"Your **{component}** problem falls under your {heading_cov}, but "
                     f"{_why_possible(primary['asset_eligibility'])}, so it needs a quick review before it can be approved.")
    elif decision == "NOT_COVERED":
        lines.append(f"Unfortunately, your **{component}** problem is **not covered** under this warranty.")
    elif decision == "INFORMATION_ONLY" and not mismatch:
        lines.append("We need a bit more information to decide.")

    if primary is not None and not exclusion and not cap:
        e = primary["asset_eligibility"]
        lines.append("")
        lines.append("**Here is why:**")
        lines.append(f"- Your {heading_cov} lasts {_limits_phrase(e)}.")
        truck = _truck_status_phrase(e)
        if truck:
            lines.append(f"- Your truck was {truck}.")
        if primary.get("quote"):
            lines.append(f"- The warranty says: \"{primary['quote'][:200]}\"")
    others = [c for c in real if c is not primary][:2]
    if others:
        lines.append("")
        lines.append("**Other coverage we checked:**")
        for c in others:
            verdict = c["decision"].replace("_", " ").lower()
            tag = " (optional plan)" if c.get("_optional") else ""
            lines.append(f"- **{c['warranty_heading']}**{tag}: {verdict}.")
    codes = ", ".join(str(c.get("coverage_id")) for c in real if c.get("coverage_id"))
    if codes:
        lines.append("")
        lines.append(f"_For warranty staff — coverage reference: {codes}_")
    return "\n".join(lines)


_NOT_LISTED_MAX_CONF = 0.5


def _not_listed(real: list[dict]) -> bool:
    """Only loosely related rows: none names the part, none is the defect's own subsystem
    (an engine problem vs an 'Engine' row is never 'not listed'), and the model saw no real link."""
    return bool(real) and all(float(c.get("_spec") or 0) < 1.0 and not c.get("_cat_match")
                              and not c.get("_cx_unavailable") for c in real) and \
        max(float(c.get("context_confidence_score") or 0) for c in real) < _NOT_LISTED_MAX_CONF


def _category_match(row: dict, interp: dict) -> bool:
    cat = str(interp.get("defect_category") or "").strip().lower()
    if not cat:
        return False
    h = row.get("coverage_hierarchy") or {}
    return cat in {str(h.get("subsystem") or "").strip().lower(), str(h.get("component_group") or "").strip().lower()}


def _public_clause(c: dict) -> dict:
    out = {k: v for k, v in c.items() if not k.startswith("_")}
    out["name_specificity"] = c.get("_spec")
    out["optional_plan"] = bool(c.get("_optional"))
    out["excluded"] = bool(c.get("_excluded"))
    return out


def handle_defect_workflow(question, context, document_id, conversation_history):
    llm = LlmService()
    context = context or {}
    eligibility = context.get("eligibility") or {}
    reported_defect = question

    # 1) resolve the document (always the chosen one)
    docs = resolve_documents_by_make_model_year(
        context.get("make"), context.get("model"), context.get("year"), document_id=document_id
    )
    if not docs:
        return {"responseType": "answer",
                "answer": "I need a certified warranty document to evaluate this defect.",
                "evidence": [], "confidence": 0.3, "filters": {}, "context": context}

    doc = docs[0]
    schema = doc.get("master_schema") or {}
    all_rows = _collect_rows(docs)

    # 2) the asset: make/model/year from the document; date/mileage from the driver
    asset = {
        "make": (schema.get("asset_context") or {}).get("make") or (schema.get("applicability") or {}).get("make"),
        "model": (schema.get("asset_context") or {}).get("model"),
        "model_year": (schema.get("applicability") or {}).get("model_years", {}).get("from"),
        "vin": (schema.get("asset_context") or {}).get("vin"),
        "purchase_date": eligibility.get("purchase_date"),
        "current_mileage": eligibility.get("current_mileage"),
        "_applicability": schema.get("applicability") or {},
    }

    # The document's own text: exclusions and document-level caps. Loaded while the
    # interpretation call runs.
    text_future = _submit(rules.load_document_text, document_id)

    # 3) interpret the defect
    interp = interpret_defect(reported_defect, asset, llm)
    interp_public = {
        "reported_defect": reported_defect,
        "interpreted_component": interp.get("interpreted_component"),
        "interpreted_failure_type": interp.get("interpreted_failure_type"),
        "defect_category": interp.get("defect_category"),
    }
    component = interp_public.get("interpreted_component") or "issue"
    terms = rules.component_terms(reported_defect, interp)

    # A problem too vague to tie to any part ("it makes a weird noise sometimes"): the
    # interpreter says the component is unidentified, with low confidence. Ask for detail.
    vague = _is_vague(interp)

    # 4) candidate clauses: hierarchy match, system fallback, plus rows that NAME the part
    matched_rows = [] if vague else match_coverage_rows(all_rows, interp.get("candidate_targets") or [])
    if not matched_rows and not vague:
        matched_rows = _name_fallback_match(reported_defect, interp, all_rows)
    if not vague:
        matched_rows = _add_specific_rows(matched_rows, all_rows, terms, interp)
    if not matched_rows and not vague:
        matched_rows = _text_fallback_match(all_rows, terms)
    for r in matched_rows:
        r["_spec"] = rules.name_specificity(r, terms)
        r["_rank"] = max(float(r["_spec"] or 0), 0.9 * rules.text_specificity(r, terms))
        r["_optional"] = rules.is_optional_row(r, schema)
    matched_rows.sort(key=lambda r: (_is_secondary_row(r), -float(r.get("_rank") or 0),
                                     -float(r.get("_match_score") or 0), str(r.get("coverage_id"))))
    matched_rows = matched_rows[:_MAX_CLAUSES]
    real_rows = [r for r in matched_rows if not _is_secondary_row(r)]

    try:
        doc_text = text_future.result(timeout=20)
    except Exception:
        doc_text = ""

    # 5) wrong vehicle, document-level mileage cap
    mismatch = rules.vehicle_mismatch(reported_defect, interp, schema, doc)
    cap = rules.applicable_cap(rules.find_mileage_caps(doc_text, schema), reported_defect)
    try:
        cur_miles = int(float(str(eligibility.get("current_mileage")).replace(",", ""))) \
            if eligibility.get("current_mileage") not in (None, "") else None
    except ValueError:
        cur_miles = None
    cap_hit = cap if (cap and cur_miles is not None and cur_miles > int(cap["value"])) else None

    # 6) exclusions from the warranty's own text + why_matched per clause, in parallel
    passages = rules.exclusion_passages(doc_text, schema, terms)
    excl_future = _submit(rules.check_exclusions_llm, reported_defect, interp, real_rows,
                          passages, llm, _load_prompt)
    cx_futures = [_submit(_clause_context, reported_defect, row, document_id, llm) for row in matched_rows]
    # Bounded waits: a slow or rate-limited OpenAI call must not push the whole defect past the
    # backend's 120 s timeout. On timeout: no exclusion found (said so) / a neutral explanation.
    deadline = time.monotonic() + _PARALLEL_BUDGET_S
    excl_timed_out = False
    try:
        llm_excl = excl_future.result(timeout=max(1.0, deadline - time.monotonic()))
    except Exception as exc:
        logger.warning("exclusion check unavailable (%s); continuing without it", type(exc).__name__)
        llm_excl = {"excluded": False, "scope": None, "coverage_ids": [], "quote": None, "reason": None, "confidence": 0.0}
        excl_timed_out = True
    cxs = []
    for row, f in zip(matched_rows, cx_futures):
        try:
            cxs.append(f.result(timeout=max(1.0, deadline - time.monotonic())))
        except Exception as exc:
            logger.warning("why_matched unavailable for %s (%s)", row.get("coverage_id"), type(exc).__name__)
            cxs.append({"page_number": (row.get("source_reference") or {}).get("page"),
                        "chunk_id": f"{document_id}-CHUNK-{row.get('coverage_id')}",
                        "matched_context_summary": "", "why_matched": "",
                        # unknown strength: weak for a row that does not name the part (goes to
                        # review, never a confident COVERED), neutral for one that does
                        "context_confidence_score": 0.6 if float(row.get("_spec") or 0) >= 1.0 else 0.45,
                        "_unavailable": True})

    doc_excl, _ = _load_doc_exclusions(document_id)
    legacy = _check_exclusions(interp, doc_excl)  # wear / accident flags from the interpretation
    global_excl = None
    if llm_excl.get("excluded") and llm_excl.get("scope") == "all":
        global_excl = llm_excl
    elif legacy.get("strong_exclusion"):
        first = legacy["exclusions_checked"][0]
        global_excl = {"excluded": True, "scope": "all", "coverage_ids": [],
                       "quote": first.get("warranty_heading"), "reason": first.get("explanation"),
                       "confidence": first.get("exclusion_confidence_score") or 0.9,
                       "page": first.get("page_number")}
    scoped_ids = set(llm_excl.get("coverage_ids") or []) if (llm_excl.get("excluded") and llm_excl.get("scope") == "coverages") else set()
    if scoped_ids:
        # The same coverage often appears twice (schedule row + quick-reference row): an exclusion
        # written under one applies to its twin with the same component group.
        groups = {_row_group(r) for r in real_rows if str(r.get("coverage_id")) in scoped_ids} - {""}
        scoped_ids |= {str(r.get("coverage_id")) for r in real_rows if _row_group(r) in groups}
    excl_any = global_excl or (llm_excl if scoped_ids else None)
    excl_page = None
    if excl_any and excl_any.get("quote"):
        excl_page = excl_any.get("page") or rules.quote_page(excl_any["quote"], document_id)
    if excl_any:
        exclusions_checked = [_excl_entry("Strong exclusion found", excl_any.get("confidence") or 0.9,
                                          excl_any.get("reason") or "The warranty excludes this.",
                                          heading="Warranty exclusion", page=excl_page,
                                          quote=excl_any.get("quote"))]
    elif excl_timed_out:
        exclusions_checked = [_excl_entry("Exclusion check unavailable", 0.0,
                                          "We could not check this warranty's exclusion list right now; a reviewer should confirm.")]
    else:
        exclusions_checked = [_excl_entry("No strong exclusion found", 0.6 if passages else 0.4,
                                          "We checked this warranty's exclusion list and found nothing that names this problem."
                                          if passages else "This warranty's text has no exclusion list we could check.")]

    no_inputs = not eligibility.get("purchase_date") and not eligibility.get("current_mileage")
    has_limited = any(((r.get("coverage_period") or {}).get("duration_months") is not None or
                       (r.get("coverage_period") or {}).get("mileage_limit") is not None) for r in matched_rows)
    info_only = has_limited and no_inputs and not global_excl and not cap_hit

    # 7) nothing in the coverage list matched (TE-10: an explicit decision, never NULL)
    if not real_rows and not matched_rows:
        if global_excl:
            decision, conf = "NOT_COVERED", rules.calibrate_confidence("NOT_COVERED", {}, [], None, global_excl, None, False)
            clause = {"rank": 1, "coverage_id": "exclusion", "warranty_heading": "Warranty exclusion",
                      "coverage_type": "Exclusion", "context_confidence_score": conf,
                      "matched_context_summary": "", "why_matched": global_excl.get("reason") or "",
                      "page_number": excl_page, "chunk_id": None, "decision": "NOT_COVERED",
                      "asset_eligibility": {}, "explanation": "The warranty explicitly excludes this.",
                      "document_id": document_id, "quote": global_excl.get("quote"), "bbox": None}
            clauses = [clause]
            answer = _verdict_message("NOT_COVERED", None, [], component, None, global_excl, None, None, False)
        elif vague:
            decision, conf, clauses = "INFORMATION_ONLY", 0.3, []
            answer = (_verdict_header("INFORMATION_ONLY") + "\n\n"
                      "We need a little more detail to check this against your warranty. Please tell us:\n"
                      "- **which part** seems to be the problem (for example engine, brakes, air conditioning, starter);\n"
                      "- **what it is doing** (noise, leak, won't start, warning light) and **since when**;\n"
                      "- any **warning light or code** on the dashboard.\n\n"
                      "Then ask again and we will look for the matching clause.")
        else:
            # Name the coverages in the warranty's own words, not internal system labels.
            names = []
            for r in all_rows:
                n = str(r.get("coverage_name") or "").strip()
                if n and not _is_secondary_row(r) and n not in names:
                    names.append(n)
            listed = ", ".join(names[:6]) + (" and more" if len(names) > 6 else "")
            decision, conf, clauses = "NOT_COVERED", 0.6, []
            answer = ("❌ **Not covered: this part is not listed in the warranty.**\n\n"
                      + (f"This warranty lists: {listed}. " if listed else "")
                      + f"Your **{component}** problem does not match any of them. "
                      "If you believe it should be covered, a warranty reviewer can take a closer look.")
        if mismatch:
            decision, conf = "INFORMATION_ONLY", 0.4
            answer = _verdict_header(decision) + "\n\n⚠️ **Wrong vehicle?** " + _mismatch_sentence(mismatch) + "\n\n" + answer
        return {"responseType": "multi_decision", "request_id": _request_id(),
                "primary_decision": decision, "coverageDecision": decision,
                "overall_confidence_score": conf, "confidence": conf,
                "defect_interpretation": interp_public,
                "asset": {k: asset.get(k) for k in ("make", "model", "model_year", "vin", "purchase_date", "current_mileage")},
                "exclusions_checked": exclusions_checked, "vehicle_mismatch": mismatch,
                "clause_results": clauses, "user_message": answer, "answer": answer,
                "evidence": [], "filters": {},
                "context": {**context, "activeDefect": reported_defect,
                            "lastResult": {"reported_defect": reported_defect, "primary_decision": decision,
                                           "clause_results": [], "exclusions_checked": exclusions_checked}}}

    # 8) one result per clause
    clause_results = []
    for row, cx in zip(matched_rows, cxs):
        elig = compute_clause_eligibility(row, asset)
        if info_only:
            decision = "INFORMATION_ONLY"
        else:
            # A row whose NAME names the failed part is not a "weak match", whatever the
            # explanation model scored; the weak-match downgrade is for loosely related rows.
            match_conf = cx["context_confidence_score"]
            if float(row.get("_spec") or 0) >= 1.0:
                match_conf = max(match_conf, 0.6)
            decision = decide_one_clause(elig, match_conf, bool(global_excl))
        # "Covered" needs a clause that names the part (in its name or its text). A clause that
        # only relates to it (radiator vs "Engine Internal Components: block, head, ...") is at
        # most "possibly covered": the maker decides.
        unnamed = (float(row.get("_spec") or 0) < 1.0 and rules.text_specificity(row, terms) < 1.0)
        if unnamed and decision == "COVERED":
            decision = "POSSIBLY_COVERED"
        excluded_here = str(row.get("coverage_id")) in scoped_ids
        if excluded_here:
            decision = "NOT_COVERED"
        if cap_hit:
            elig["document_mileage_cap"] = int(cap_hit["value"])
            elig["document_mileage_cap_quote"] = cap_hit["quote"]
            if not info_only:
                decision = "NOT_COVERED"
        if mismatch and decision == "COVERED":
            decision = "POSSIBLY_COVERED"
        if excluded_here or global_excl:
            explanation = f"Excluded by the warranty: \"{(excl_any or {}).get('quote')}\""
        elif cap_hit:
            explanation = f"This warranty ends at {int(cap_hit['value']):,} total miles."
        elif unnamed and decision == "POSSIBLY_COVERED":
            explanation = (f"Your {row.get('coverage_name')} coverage does not name this part, so whether it "
                           "covers it is the maker's call. Ask your dealer to check.")
        else:
            explanation = _clause_explanation(decision, row, elig, interp_public, cx["context_confidence_score"])
        clause_results.append({
            "rank": 0,
            "coverage_id": row.get("coverage_id"),
            "warranty_heading": row.get("coverage_name"),
            "coverage_type": row.get("coverage_type"),
            "context_confidence_score": cx["context_confidence_score"],
            "matched_context_summary": cx["matched_context_summary"],
            "why_matched": cx["why_matched"],
            "page_number": cx["page_number"],
            "chunk_id": cx["chunk_id"],
            "decision": decision,
            "asset_eligibility": {**elig, "plan_start": bool(eligibility.get("purchase_date_is_plan")),
                                  "in_service": bool(eligibility.get("purchase_date_is_in_service"))}
                                 if isinstance(elig, dict) else elig,
            "explanation": explanation,
            "document_id": document_id,
            "quote": _clause_quote(row),
            "bbox": (row.get("source_reference") or {}).get("bbox"),
            "_spec": row.get("_spec"), "_optional": row.get("_optional"), "_excluded": excluded_here,
            "_match_score": row.get("_match_score"), "_system": _row_system(row),
            "_pos_conflict": rules.position_conflict(row, terms),
            "_cat_match": _category_match(row, interp),
            "_cx_unavailable": bool(cx.get("_unavailable")),
            "_unnamed": unnamed,
        })

    # 9) the headline verdict: deterministic, from the applicable component clauses
    real = [c for c in clause_results if not _is_secondary_result(c)] or clause_results
    note = None
    if global_excl:
        primary = sorted(real, key=rules._clause_sort_key)[0]
        overall = "NOT_COVERED"
    elif scoped_ids and all(c.get("_excluded") for c in real):
        primary = sorted(real, key=rules._clause_sort_key)[0]
        overall = "NOT_COVERED"
    elif _not_listed(real):
        # Only loosely related rows matched (no row names the part and the model saw no real
        # link): the part is not in this warranty's coverage list (TE-10, e.g. a sunroof motor).
        primary = sorted(real, key=rules._clause_sort_key)[0]
        overall, note = "NOT_COVERED", "not_listed"
        for c in real:
            if c["decision"] != "NOT_COVERED":
                c["decision"] = "NOT_COVERED"
                c["explanation"] = "Only loosely related to your problem; this coverage does not name that part."
    else:
        overall, primary, note = rules.choose_headline(real)
    if cap_hit:
        overall = "NOT_COVERED"
    if info_only:
        overall = "INFORMATION_ONLY"
    if mismatch:
        overall = "INFORMATION_ONLY"
    used_note = None
    if (eligibility.get("bought_used") and (eligibility.get("warranty_kind") or "regular") != "extended"
            and not mismatch and not info_only and not cap_hit):
        transfer = rules.transfer_status(doc_text)
        if transfer["status"] == "not_transferable" and overall in ("COVERED", "POSSIBLY_COVERED"):
            overall, used_note = "NOT_COVERED", {"kind": "not_transferable", **transfer}
        elif transfer["status"] == "conditional" and overall == "COVERED":
            overall, used_note = "POSSIBLY_COVERED", {"kind": "conditional", **transfer}
        elif (not eligibility.get("purchase_date_is_in_service") and overall == "COVERED"
              and (primary.get("asset_eligibility") or {}).get("duration_months") is not None):
            overall, used_note = "POSSIBLY_COVERED", {"kind": "no_in_service"}
    exclusion_for_msg = excl_any if (global_excl or (primary.get("_excluded") and overall == "NOT_COVERED")) else None
    if note == "excluded":
        note = None
    conf = rules.calibrate_confidence(overall, primary, real, note,
                                      exclusion_for_msg, mismatch, bool(cap_hit))
    if note == "not_listed":
        conf = 0.6
    if excl_timed_out:
        conf = min(conf, 0.7)  # the exclusion list was not checked
    if used_note:
        conf = {"not_transferable": 0.85, "conditional": 0.6, "no_in_service": 0.6}[used_note["kind"]]
        if used_note["kind"] == "no_in_service" and primary.get("decision") == "COVERED":
            primary["decision"] = "POSSIBLY_COVERED"
            primary["explanation"] = ("Matches this coverage, but the truck was bought used: its warranty started when it "
                                      "was first sold new. Add the original in-service date for an exact answer.")

    rest = sorted([c for c in clause_results if c is not primary],
                  key=lambda c: (_is_secondary_result(c),) + rules._clause_sort_key(c))
    ordered = [primary] + rest
    if exclusion_for_msg and overall == "NOT_COVERED" and exclusion_for_msg.get("quote"):
        # The exclusion decided it: cite the exclusion's own words and page first, so the
        # result card and "View in PDF" show the exclusion, not the coverage row it overrides.
        ordered.insert(0, {
            "coverage_id": "exclusion", "warranty_heading": "Warranty exclusion",
            "coverage_type": "Exclusion", "context_confidence_score": conf,
            "matched_context_summary": "", "why_matched": exclusion_for_msg.get("reason") or "",
            "page_number": excl_page, "chunk_id": None, "decision": "NOT_COVERED",
            "asset_eligibility": {}, "explanation": "The warranty explicitly excludes this.",
            "document_id": document_id, "quote": exclusion_for_msg.get("quote"), "bbox": None,
            "_excluded": True})
    elif used_note and used_note.get("quote"):
        # Used asset: the warranty's own words about a later owner decided it; cite them first.
        ordered.insert(0, {
            "coverage_id": "transfer",
            "warranty_heading": ("Original owner only" if used_note["kind"] == "not_transferable"
                                 else "Transfer to a later owner"),
            "coverage_type": "Transfer", "context_confidence_score": conf,
            "matched_context_summary": "", "why_matched": "",
            "page_number": rules.quote_page(used_note["quote"], document_id), "chunk_id": None,
            "decision": overall, "asset_eligibility": {},
            "explanation": ("The maker's warranty covers only the first owner, and this truck was bought used."
                            if used_note["kind"] == "not_transferable"
                            else "The warranty passes to a later owner only under a condition; ask your dealer."),
            "document_id": document_id, "quote": used_note["quote"], "bbox": None})
    elif note == "not_listed" and overall == "NOT_COVERED":
        # No row names the part: don't cite a loosely related clause (an engine clause for a
        # wheel bearing) as if it decided. The loosely related rows follow, marked as such.
        ordered.insert(0, {
            "coverage_id": "not_listed", "warranty_heading": "Not in this warranty's coverage list",
            "coverage_type": "Not listed", "context_confidence_score": conf,
            "matched_context_summary": "", "why_matched": "",
            "page_number": None, "chunk_id": None, "decision": "NOT_COVERED",
            "asset_eligibility": {}, "explanation": f"This warranty does not list your {component} problem among the parts it covers.",
            "document_id": document_id, "quote": None, "bbox": None})
    for i, c in enumerate(ordered, start=1):
        c["rank"] = i
    real_ordered = [c for c in ordered if not _is_secondary_result(c)
                    and c.get("coverage_id") not in ("exclusion", "not_listed", "transfer")]
    user_message = _verdict_message(overall, primary, real_ordered, component, note,
                                    exclusion_for_msg, mismatch, cap_hit if overall == "NOT_COVERED" else None,
                                    info_only, used=used_note)
    public = [_public_clause(c) for c in ordered]

    return {
        "responseType": "multi_decision",
        "request_id": _request_id(),
        "primary_decision": overall,
        "overall_confidence_score": conf,
        "defect_interpretation": interp_public,
        "asset": {k: asset.get(k) for k in ("make", "model", "model_year", "vin", "purchase_date", "current_mileage")},
        "exclusions_checked": exclusions_checked,
        "vehicle_mismatch": mismatch,
        "document_mileage_cap": cap_hit,
        "headline_note": note,
        "clause_results": public,
        "user_message": user_message,
        "coverageDecision": overall,
        "answer": user_message,
        "confidence": conf,
        "filters": {},
        "context": {
            **context,
            "selectedCoverageId": None,
            "activeDefect": reported_defect,
            "lastResult": {
                "reported_defect": reported_defect,
                "primary_decision": overall,
                "clause_results": [
                    {k: c.get(k) for k in ("warranty_heading", "coverage_id", "decision", "why_matched",
                                           "explanation", "asset_eligibility")}
                    for c in public
                ],
                "exclusions_checked": exclusions_checked,
            },
        },
    }
