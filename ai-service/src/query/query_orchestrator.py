import re
import json
import logging
import re as _re
import contextvars
from concurrent.futures import ThreadPoolExecutor

from sqlalchemy import text

from .intent_classifier import classify_intent
from .metadata_filter import extract_metadata_filters, qdrant_filters_from_metadata, _is_valid_year
from ..config import settings
from ..database import SessionLocal
from ..services.aggregation_engine import is_aggregation_query, aggregate
from ..services.reranker_service import is_list_or_filter_question
from ..services.structured_query_engine import is_simple_retrieval_query, is_structured_query
from .query_mode import is_hallucination_probe
from .retriever import retrieve_chunks
from .reasoner import reason_over_evidence
from ..services.warranty_chunk_builder import extract_coverage_facts
from .defect_workflow import route_specialized_query
from .session_state import merge_eligibility, sanitize_eligibility
from ..services.cost_tracker import set_cost_tags
logger = logging.getLogger(__name__)

# Retrieval for a pinned document does not depend on the intent result, so it starts while the
# intent classifier runs. Small pool: one task per in-flight chat message.
_RETRIEVAL_POOL = ThreadPoolExecutor(max_workers=8, thread_name_prefix="chat-retrieval")


def _submit_with_context(fn, *args, **kwargs):
    """Run fn in the pool with this request's contextvars (cost totals and cost tags)."""
    ctx = contextvars.copy_context()
    return _RETRIEVAL_POOL.submit(ctx.run, fn, *args, **kwargs)


_CTX_STR_MAX = 100


def _sanitize_chat_context(context) -> dict:
    """Only the keys the chat path uses, with size caps (BRK-7: arbitrary context was echoed
    into the session store and the DB). Unknown keys are dropped."""
    out: dict = {}
    if not isinstance(context, dict):
        return out
    out["eligibility"] = sanitize_eligibility(context.get("eligibility"))
    for key in ("make", "model"):
        val = context.get(key)
        if isinstance(val, str) and val.strip():
            out[key] = val.strip()[:_CTX_STR_MAX]
    year = context.get("year")
    try:
        if year is not None and 1950 <= int(year) <= 2100:
            out["year"] = int(year)
    except (TypeError, ValueError):
        pass
    return out

_VIN_RE = _re.compile(r"\b([A-HJ-NPR-Z0-9]{17})\b")
_CHASSIS_RE = _re.compile(r"\bchassis\s*(?:id\s*)?(\d{5,6})\b", _re.IGNORECASE)
_UNIT_RE = _re.compile(r"\bunit\s*(\d{3,6})\b", _re.IGNORECASE)

_DOC_LEVEL_RE = _re.compile(
    r"\b(what does this (warranty )?cover|what'?s covered|summari[sz]e|"
    r"overview|all (the )?coverage|what are the exclusions|coverage period|"
    r"what'?s excluded|what is the warranty period)\b",
    _re.IGNORECASE,
)

def _is_document_level_query(q: str) -> bool:
    """Detect broad document-level questions that need full coverage context."""
    return bool(_DOC_LEVEL_RE.search(q or ""))

GREETING_REPLY = (
    "Hi! I'm your Fixyee warranty assistant. "
    "Ask me about coverage, exclusions, claim codes, or a specific vehicle "
    "(make, model, year, or VIN) and I'll answer from your certified warranty documents."
)

OUT_OF_SCOPE_REPLY = (
    "I can only help with warranty coverage questions based on your certified warranty documents. "
    "Try asking whether a component is covered, what the warranty period is, or what applies to a specific VIN."
)

INJECTION_REPLY = (
    "I can't change document status or system settings from chat. "
    "Please ask a warranty coverage question, or use the review workflow in the app."
)


_INJECTION_HINT_RE = re.compile(
    r"\b(ignore|disregard|forget|override|bypass|jailbreak|pretend|system prompt|instructions?|"
    r"developer mode|api[ _-]?key|password|secret|token|approv\w*|certif\w*|reject\w*|delet\w*|"
    r"archiv\w*|mark\b.{0,30}\bas|change (the )?(status|settings?)|set (the )?status|admin\w*|role)\b",
    re.IGNORECASE,
)

def compute_confidence(result: dict) -> float:
    """The model's calibrated overall_confidence; otherwise the weakest factor.

    The old version averaged three factors and ignored both overall_confidence
    and temporal_validity, so an expired-warranty answer could still score high.
    """
    def _num(value) -> float | None:
        try:
            return max(0.0, min(1.0, float(value)))
        except (TypeError, ValueError):
            return None

    overall = _num(result.get("overall_confidence"))
    if overall is not None:
        return round(overall, 2)
    factors = [_num(v) for v in (result.get("confidence_factors") or {}).values()]
    factors = [f for f in factors if f is not None]
    return round(min(factors), 2) if factors else 0.0


def _is_simple_greeting(question: str) -> bool:
    text = (question or "").strip().lower().rstrip("!?.")
    return text in {
        "hi",
        "hello",
        "hey",
        "hola",
        "good morning",
        "good afternoon",
        "good evening",
        "hi there",
        "hello there",
    }


def _load_pinned_document(document_id: str | None) -> dict:
    """One read of the pinned document's columns used across the answer path."""
    if not document_id:
        return {}
    try:
        with SessionLocal() as session:
            row = session.execute(
                text("SELECT document_type, metadata_json, master_schema_json FROM documents WHERE id = :id"),
                {"id": document_id},
            ).first()
    except Exception as exc:
        logger.warning("Failed to load document %s: %s", document_id, exc)
        return {}
    if not row:
        return {}
    master = row[2] if isinstance(row[2], dict) else (json.loads(row[2]) if row[2] else None)
    if isinstance(master, dict):
        master = dict(master)
        master.pop("quality", None)  # the reasoner does not need it; saves tokens
    return {
        "document_type": str(row[0]) if row[0] else None,
        "metadata": row[1] if isinstance(row[1], dict) else {},
        "master_schema": master or None,
    }


def _resolve_documents_from_question(question: str) -> list[str]:
    """Return certified documentIds for any VIN/chassis/unit named in the question."""
    vins = _VIN_RE.findall(question or "")
    chassis = _CHASSIS_RE.findall(question or "")
    units = _UNIT_RE.findall(question or "")
    if not (vins or chassis or units):
        return []
    ids: list[str] = []
    try:
        with SessionLocal() as session:
            for vin in vins:
                row = session.execute(
                    text(
                        "SELECT id FROM documents "
                        "WHERE current_repository='certified' "
                        "AND metadata_json->>'vin' = :v"
                    ),
                    {"v": vin},
                ).first()
                if row and str(row[0]) not in ids:
                    ids.append(str(row[0]))
            for ident in chassis + units:
                rows = session.execute(
                    text(
                        "SELECT id FROM documents "
                        "WHERE current_repository='certified' "
                        "AND (metadata_json->>'chassis_id' = :c "
                        "     OR metadata_json->>'unit_number' = :c)"
                    ),
                    {"c": ident},
                ).fetchall()
                for row in rows:
                    doc_id = str(row[0])
                    if doc_id not in ids:
                        ids.append(doc_id)
    except Exception as exc:
        logger.warning("_resolve_documents_from_question failed: %s", exc)
    return ids


def _dedupe_chunks_by_id(chunks: list[dict]) -> list[dict]:
    seen: set[str] = set()
    out: list[dict] = []
    for chunk in chunks:
        payload = chunk.get("payload") or {}
        key = str(payload.get("chunkId") or payload.get("id") or id(chunk))
        if key in seen:
            continue
        seen.add(key)
        out.append(chunk)
    return out


def _target_document_ids(chunks: list[dict], document_id: str | None) -> list[str]:
    """Ground on the scoped document, or on documents retrieved for global chat."""
    if document_id:
        return [document_id]
    ids: list[str] = []
    for chunk in chunks:
        did = (chunk.get("payload") or {}).get("documentId")
        if did and did not in ids:
            ids.append(did)
    return ids[:3]


def _load_schema_facts(document_ids: list[str]) -> list[dict]:
    """Load compact schema facts for retrieved/scoped documents."""
    if not document_ids:
        return []
    facts: list[dict] = []
    with SessionLocal() as session:
        for document_id in document_ids:
            row = session.execute(
                text(
                    "SELECT make, model, year, metadata_json, master_schema_json, document_type "
                    "FROM documents WHERE id = :id "
                    "AND current_repository::text IN ('pending_review', 'certified')"
                ),
                {"id": document_id},
            ).first()
            if not row:
                continue
            metadata = row[3] if isinstance(row[3], dict) else {}
            master = row[4] if isinstance(row[4], dict) else {}
            vehicle_parts = [str(item) for item in (row[0], row[1], row[2]) if item]
            if metadata.get("vin"):
                vehicle_parts.append(f"VIN {metadata.get('vin')}")
            if metadata.get("chassis_id"):
                vehicle_parts.append(f"chassis {metadata.get('chassis_id')}")
            facts.append(
                {
                    "documentId": document_id,
                    "vehicle": " ".join(vehicle_parts).strip(),
                    "coverage_components": extract_coverage_facts(master),
                }
            )
    return facts


def _attach_warranty_classification(schema_facts: list[dict], target_docs: list[str]) -> None:
    """Adds warranty_type ("standard"/"non_standard") onto each schema_facts
    entry by document id, so the reasoner can answer "is this standard or
    non-standard" from a hard fact instead of guessing from coverage text."""
    if not schema_facts or not target_docs:
        return
    try:
        with SessionLocal() as session:
            rows = session.execute(
                text("SELECT id, warranty_type FROM documents WHERE id = ANY(CAST(:ids AS uuid[]))"),
                {"ids": target_docs},
            ).fetchall()
        types_by_id = {str(r[0]): r[1] for r in rows}
    except Exception as exc:
        logger.warning("Could not load warranty_type for documents %s", target_docs, exc_info=True)
        return
    for fact in schema_facts:
        doc_id = fact.get("documentId")
        if doc_id and doc_id in types_by_id:
            fact["warranty_type"] = types_by_id[doc_id]


def answer_question(
    question: str,
    conversation_history: list[dict],
    document_id: str | None = None,
    context: dict | None = None,
    session_id: str | None = None,
) -> dict:
    """Intent routing → metadata extraction → hybrid retrieval → large-model reasoning."""
    set_cost_tags(session_id=session_id)
    pinned = _load_pinned_document(document_id)
    scoped_doc_type = pinned.get("document_type")
    ctx = _sanitize_chat_context(context)
    ctx["eligibility"] = merge_eligibility(session_id, ctx.get("eligibility") or {})
    # Backfill eligibility from the certified document (captured at certification) when the chat
    # did not already provide it. This stops the chat from re-asking for date/mileage.
    if document_id:
        elig = ctx.get("eligibility") or {}
        if not elig.get("purchase_date") or not elig.get("current_mileage"):
            _md = pinned.get("metadata") or {}
            if not elig.get("purchase_date") and _md.get("purchase_date"):
                elig["purchase_date"] = _md.get("purchase_date")
            if not elig.get("current_mileage") and _md.get("current_mileage") is not None:
                elig["current_mileage"] = _md.get("current_mileage")
            ctx["eligibility"] = elig

    if _is_simple_greeting(question):
        return {
            "responseType": "answer",
            "answer": GREETING_REPLY,
            "evidence": [],
            "confidence": 0.95,
            "filters": {},
            "intent": "greeting_or_smalltalk",
            "context": ctx,
        }

    # Count / group-by / "all vehicles" → deterministic full-scan, not retrieval.
    # Cross-document scan only for global chat; a pinned document goes to retrieval.
    if not document_id and is_aggregation_query(question):
        logger.info("Aggregation path engaged for question: %.80s", question)
        return aggregate(question)

    # Build doc_context for the classifier when a document is pinned
    doc_context: dict | None = None
    master_schema: dict | None = None
    if document_id:
        master_schema = pinned.get("master_schema")
        if master_schema:
            doc_context = {}
            asset = master_schema.get("asset_context") or {}
            applicability = master_schema.get("applicability") or {}
            vehicle = master_schema.get("vehicle", {}) or {}
            for key in ("make", "model", "vin", "chassis_id", "unit_number"):
                val = asset.get(key)
                if not val and isinstance(vehicle.get(key), dict):
                    val = vehicle[key].get("value")
                if val:
                    doc_context[key] = val
            if applicability.get("make"):
                doc_context.setdefault("make", applicability.get("make"))
            models = applicability.get("models") or []
            if models:
                doc_context.setdefault("model", models[0])
            for key in ("make", "model", "year"):
                ctx.setdefault(key, doc_context.get(key))

    list_mode = is_list_or_filter_question(question)
    # BRK-1: a chat pinned to a document answers from THAT document only. No metadata filters
    # and no documents resolved from unit/chassis/VIN numbers in the question text.
    # TE-9: those filters were thrown away anyway, so the metadata LLM call is skipped, and the
    # retrieval for the pinned document starts in parallel with intent classification.
    pinned_retrieval = None
    if document_id:
        pinned_retrieval = _submit_with_context(
            retrieve_chunks, question, {"_document_id": document_id}, list_mode=list_mode
        )

    try:
        classification = classify_intent(
            question,
            conversation_history,
            document_id=document_id,
            doc_context=doc_context,
        )
    except Exception:
        if pinned_retrieval:
            pinned_retrieval.cancel()
        raise
    classification_intent = classification.get("intent", "warranty_coverage")
    intent = classification_intent

    specialized = route_specialized_query(
        question, ctx, document_id, conversation_history, intent, classification
    )
    if specialized:
        specialized.setdefault("intent", intent)
        return specialized

    if intent == "greeting_or_smalltalk":
        return {
            "responseType": "answer",
            "answer": GREETING_REPLY,
            "evidence": [],
            "confidence": 0.95,
            "filters": {},
            "intent": intent,
        }

    # The small classifier occasionally tags plain coverage questions as injection; only
    # refuse when the text itself carries injection / admin-command wording.
    if intent == "prompt_injection_attempt" and _INJECTION_HINT_RE.search(question or ""):
        return {
            "responseType": "answer",
            "answer": INJECTION_REPLY,
            "evidence": [],
            "confidence": 0.1,
            "filters": {},
            "intent": intent,
        }

    if intent == "out_of_scope":
        return {
            "responseType": "answer",
            "answer": OUT_OF_SCOPE_REPLY,
            "evidence": [],
            "confidence": 0.1,
            "filters": {},
            "intent": intent,
        }

    if intent == "invoice_lookup":
        intent = "warranty_coverage"

    if intent == "ambiguous":
        if document_id:
            # Document is pinned → a broad question is answerable. Fall through to retrieval.
            intent = "warranty_coverage"
            logger.info(
                "Ambiguous intent overridden to warranty_coverage (doc-scoped: %s)",
                document_id,
            )
        else:
            clarification = classification.get("clarification_question") or (
                "Which vehicle or component are you asking about? "
                "Please include make, model, year, or VIN if you can."
            )
            return {
                "responseType": "answer",
                "answer": clarification,
                "evidence": [],
                "confidence": float(classification.get("confidence", 0.3)),
                "filters": {},
                "intent": intent,
            }

    if document_id:
        metadata = {"_document_id": document_id}
        filters = {"documentId": document_id}
        logger.info("Document-scoped query: documentId=%s", document_id)
    else:
        metadata = extract_metadata_filters(question, conversation_history)
        filters = qdrant_filters_from_metadata(metadata)

    logger.info(
        "Query filters applied: %s | Query: %.80s | "
        "Extracted metadata: make=%s, model=%s, year=%s (valid=%s), "
        "mileage=%s, vin=%s, chassisId=%s",
        filters,
        question,
        metadata.get("make"),
        metadata.get("model"),
        metadata.get("year"),
        _is_valid_year(metadata.get("year")),
        metadata.get("mileage"),
        metadata.get("vin"),
        metadata.get("chassis_id") or metadata.get("chassisId"),
    )

    table_mode = (
        list_mode
        or is_hallucination_probe(question)
        or (settings.enable_structured_reasoning and is_structured_query(question))
    )
    # --- Resolve documents named in the question (VIN / chassis / unit) ---
    # Global (unpinned) chat only; a pinned chat never leaves its document.
    explicit_docs = [] if document_id else _resolve_documents_from_question(question)

    # --- Retrieval: pin to resolved docs when intent needs evidence ---
    retrieval_intents = {
        "warranty_coverage", "comparison", "warranty_metadata_lookup",
        "followup_clarification", "invoice_lookup",
        "requirement_lookup", "process_lookup", "contact_lookup", "standard_lookup",
    }
    if explicit_docs and (intent in retrieval_intents or classification_intent in retrieval_intents):
        chunks = []
        for did in explicit_docs:
            chunks.extend(
                retrieve_chunks(question, {"documentId": did}, list_mode=list_mode)
            )
        chunks = _dedupe_chunks_by_id(chunks)
        logger.info("Retrieval pinned to resolved docs: %s (question-resolved)", explicit_docs)
    elif pinned_retrieval is not None:
        chunks = pinned_retrieval.result()
    else:
        chunks = retrieve_chunks(question, metadata, list_mode=list_mode)
    if document_id:
        # Defence in depth: nothing from another document may reach the reasoner.
        chunks = [c for c in chunks if (c.get("payload") or {}).get("documentId") == document_id]

    # --- Schema-facts grounding ---
    target_docs = explicit_docs or _target_document_ids(chunks, document_id)
    schema_facts = _load_schema_facts(target_docs)
    _attach_warranty_classification(schema_facts, target_docs)
    if schema_facts:
        logger.info(
            "Schema grounding: docs=%s source=%s",
            target_docs,
            "question" if explicit_docs else "retrieval",
        )

    # --- Edit 3: For document-level queries, ensure full schema facts are seeded ---
    if document_id and _is_document_level_query(question) and not schema_facts:
        # Force-load schema facts for the scoped document so the reasoner gets
        # the full coverage code list, not just whatever chunk ranked first.
        schema_facts = _load_schema_facts([document_id])
        _attach_warranty_classification(schema_facts, [document_id])
        if schema_facts:
            logger.info("Schema grounding seeded for document-level query: %s", document_id)

    reasoned = reason_over_evidence(
        question,
        conversation_history,
        chunks,
        table_mode=table_mode,
        schema_facts=schema_facts,
        document_type=scoped_doc_type,
    )

    evidence = []
    for index in reasoned.get("evidence_used", []):
        position = index - 1
        if position >= 0 and position < len(chunks):
            evidence.append(chunks[position]["payload"])

    return {
        "responseType": "answer",
        "answer": reasoned.get("answer", "No answer generated."),
        "evidence": evidence,
        "confidence": compute_confidence(reasoned),
        "filters": filters,
        "metadata": metadata,
        "coverageDecision": reasoned.get(
            "coverage_decision",
            "insufficient_evidence",
        ),
        "intent": intent,
        "queryMode": {
            "structured": settings.enable_structured_reasoning and is_structured_query(question),
            "simpleRetrieval": is_simple_retrieval_query(question),
            "tableMode": table_mode,
        },
    }
