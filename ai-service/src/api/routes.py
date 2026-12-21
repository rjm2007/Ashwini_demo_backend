import asyncio
import logging
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from fastapi import APIRouter, File, HTTPException, UploadFile
from pydantic import BaseModel
from sqlalchemy import text

from ..database import SessionLocal
from ..query.query_orchestrator import answer_question
from ..query.defect_workflow import answer_defect_thread
from ..services.qdrant_service import QdrantService
from ..workers.pipeline_orchestrator import run_act1_parse, run_act2_process
from ..services.cost_tracker import sum_document_cost, sum_session_cost
from ..services.summary_builder import build_summary_response

logger = logging.getLogger(__name__)

router = APIRouter()


class QueryRequest(BaseModel):
    question: str
    conversationHistory: list[dict[str, Any]] = []
    documentId: str | None = None
    sessionId: str | None = None
    context: dict[str, Any] | None = None

class DefectAnswerRequest(BaseModel):
    question: str
    documentId: str
    context: dict[str, Any] | None = None
    conversationHistory: list[dict[str, Any]] = []
    # Cost attribution: the backend sends the defect and the driver it belongs to.
    defectId: str | None = None
    userId: str | None = None


class SetRepositoryRequest(BaseModel):
    repository: str


ALLOWED_REPOSITORIES = {"pending_review", "reviewer_approved", "certified", "rejected", "archived"}


@router.get("/health")
async def health() -> dict[str, str]:
    return {"status": "ok"}


# Ingestion makes blocking calls (Docling, Textract, LLM) that can take minutes.
# Run each job on its own event loop in a small worker pool so it never blocks
# the API loop, and cap concurrency so a burst of uploads cannot exhaust memory.
_INGEST_POOL = ThreadPoolExecutor(max_workers=2, thread_name_prefix="ingest")

# (act, document_id) pairs queued or running in this process. A second trigger for the
# same document and act is ignored instead of queueing a duplicate job. The pipeline
# also refuses a second start in Postgres (compare-and-set), across processes.
_ACTIVE: set[tuple[int, str]] = set()
_ACTIVE_LOCK = threading.Lock()


def is_active(act: int, document_id: str) -> bool:
    with _ACTIVE_LOCK:
        return (act, document_id) in _ACTIVE


def run_in_pool(act: int, coro_fn, document_id: str, **kwargs) -> bool:
    """Queue an ingestion job. Returns False when the same job is already queued/running."""
    key = (act, document_id)
    with _ACTIVE_LOCK:
        if key in _ACTIVE:
            return False
        _ACTIVE.add(key)

    def job() -> None:
        try:
            asyncio.run(coro_fn(document_id, **kwargs))
        except Exception:  # pylint: disable=broad-except
            logger.exception("ingestion job failed for %s", document_id)
        finally:
            with _ACTIVE_LOCK:
                _ACTIVE.discard(key)

    _INGEST_POOL.submit(job)
    return True


def _require_uuid(document_id: str) -> str:
    try:
        return str(uuid.UUID(document_id))
    except (ValueError, TypeError, AttributeError):
        raise HTTPException(status_code=422, detail="document_id must be a UUID") from None


@router.post("/internal/parse/{document_id}")
async def trigger_parse(document_id: str) -> dict:
    document_id = _require_uuid(document_id)
    queued = run_in_pool(1, run_act1_parse, document_id)
    return {"status": "started" if queued else "already_running", "act": 1, "documentId": document_id}


@router.post("/internal/process/{document_id}")
async def trigger_process(document_id: str) -> dict:
    document_id = _require_uuid(document_id)
    queued = run_in_pool(2, run_act2_process, document_id)
    return {"status": "started" if queued else "already_running", "act": 2, "documentId": document_id}


@router.post("/internal/inspect-pdf")
def inspect_pdf(file: UploadFile = File(...)) -> dict:
    """Cheap pre-upload check (no rendering): {ok, pages, encrypted, reason}."""
    from ..services.pdf_inspect import inspect_pdf_bytes

    data = file.file.read()
    return inspect_pdf_bytes(data)


@router.post("/internal/sync-vehicle-payload/{document_id}")
def sync_vehicle_payload(document_id: str) -> dict:
    """Copy make/model/year/VIN/warranty type from Postgres onto the document's Qdrant points."""
    document_id = _require_uuid(document_id)
    with SessionLocal() as session:
        row = session.execute(
            text(
                "SELECT make, model, year, warranty_type, country, metadata_json "
                "FROM documents WHERE id = :id"
            ),
            {"id": document_id},
        ).first()
    if not row:
        raise HTTPException(status_code=404, detail="Document not found")
    meta = row[5] if isinstance(row[5], dict) else {}
    payload = {
        "make": row[0],
        "model": row[1],
        "year": row[2],
        "warrantyType": row[3],
        "country": row[4],
        "vin": meta.get("vin"),
        "chassisId": meta.get("chassis_id"),
    }
    try:
        updated = QdrantService().update_vehicle_payload(document_id, payload)
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
    return {"updated": updated, "documentId": document_id, "payload": payload}


@router.get("/internal/summary/{document_id}")
def get_summary(document_id: str) -> dict:
    """Return WARR-1172-shaped master schema with stats rollup."""
    with SessionLocal() as session:
        row = session.execute(
            text("SELECT master_schema_json, original_filename FROM documents WHERE id = :id"),
            {"id": document_id},
        ).first()
    if not row:
        raise HTTPException(status_code=404, detail="Document not found")
    schema = row[0] if isinstance(row[0], dict) else {}
    filename = row[1] or ""
    return build_summary_response(schema, document_id, filename)


@router.get("/cost/document/{document_id}")
def get_document_cost(document_id: str) -> dict:
    total = sum_document_cost(document_id)
    with SessionLocal() as session:
        rows = session.execute(
            text(
                "SELECT stage, provider, model, SUM(usd_cost) AS usd, COUNT(*) AS calls "
                "FROM cost_events WHERE document_id = :id GROUP BY stage, provider, model "
                "ORDER BY usd DESC"
            ),
            {"id": document_id},
        ).fetchall()
    return {
        "documentId": document_id,
        "totalUsd": total,
        "breakdown": [
            {"stage": r[0], "provider": r[1], "model": r[2], "usd": float(r[3]), "calls": r[4]}
            for r in rows
        ],
    }


@router.get("/cost/session/{session_id}")
def get_session_cost(session_id: str) -> dict:
    return {"sessionId": session_id, "totalUsd": sum_session_cost(session_id)}


@router.get("/cost/daily")
def get_daily_cost() -> dict:
    """Spend summary for the dashboard.

    Returns today's total, the month to date, and the average cost of an
    answered chat query, plus today's breakdown by stage.

    The snake_case keys are what the dashboard renders. This endpoint used to
    return only ``totalUsd``/``byStage``, which no caller read — the dashboard
    asked for ``today_usd``/``month_usd``/``avg_per_query_usd``, got undefined
    for every one of them, and therefore displayed $0.00 no matter how much had
    actually been spent. Both shapes are returned now so nothing that reads the
    old keys breaks.
    """
    with SessionLocal() as session:
        totals = session.execute(
            text(
                "SELECT "
                "  COALESCE(SUM(usd_cost) FILTER (WHERE created_at >= date_trunc('day', NOW())), 0) AS today, "
                "  COALESCE(SUM(usd_cost) FILTER (WHERE created_at >= date_trunc('month', NOW())), 0) AS month "
                "FROM cost_events"
            )
        ).first()

        rows = session.execute(
            text(
                "SELECT stage, SUM(usd_cost) FROM cost_events "
                "WHERE created_at >= date_trunc('day', NOW()) GROUP BY stage ORDER BY 2 DESC"
            )
        ).fetchall()

        # "Per query" = per answered question, so assistant replies are the
        # denominator. Guarded with NULLIF so an empty table yields 0, not a
        # division error.
        avg_row = session.execute(
            text(
                "SELECT COALESCE("
                "  (SELECT SUM(usd_cost) FROM cost_events) "
                "  / NULLIF((SELECT COUNT(*) FROM query_messages WHERE role = 'assistant'), 0)"
                ", 0)"
            )
        ).first()

    today = float(totals[0] if totals else 0)
    month = float(totals[1] if totals else 0)
    by_stage = {r[0]: float(r[1]) for r in rows}

    return {
        "today_usd": today,
        "month_usd": month,
        "avg_per_query_usd": float(avg_row[0] if avg_row else 0),
        "by_stage": by_stage,
        # Retained for backward compatibility with any older caller.
        "totalUsd": today,
        "byStage": by_stage,
    }


@router.post("/query/answer")
def query_answer(payload: QueryRequest) -> dict[str, Any]:
    # Plain def: FastAPI runs it in a worker thread. The answer path makes several
    # blocking LLM/DB calls; as async def it froze the event loop for every user.
    from ..services.cost_tracker import start_request, request_cost_summary
    start_request()
    ans = answer_question(
        payload.question,
        payload.conversationHistory,
        payload.documentId,
        context=payload.context,
        session_id=payload.sessionId,
    )
    ans["cost"] = request_cost_summary()
    return ans


@router.post("/defect/answer")
def defect_answer(payload: DefectAnswerRequest) -> dict[str, Any]:
    from ..services.cost_tracker import start_request, request_cost_summary
    start_request()
    ans = answer_defect_thread(
        question=payload.question,
        document_id=payload.documentId,
        context=payload.context,
        conversation_history=payload.conversationHistory,
        defect_id=payload.defectId,
        user_id=payload.userId,
    )
    ans["cost"] = request_cost_summary()
    return ans


@router.post("/internal/set-repository/{document_id}")
def set_repository(document_id: str, payload: SetRepositoryRequest) -> dict[str, Any]:
    document_id = _require_uuid(document_id)
    if payload.repository not in ALLOWED_REPOSITORIES:
        raise HTTPException(
            status_code=400,
            detail=f"repository must be one of {sorted(ALLOWED_REPOSITORIES)}",
        )
    try:
        qdrant = QdrantService()
        updated = qdrant.update_repository(document_id, payload.repository)
        if updated == 0:
            raise HTTPException(
                status_code=404,
                detail=f"No chunks found in Qdrant for document {document_id}.",
            )
        return {
            "success": True,
            "documentId": document_id,
            "repository": payload.repository,
            "updatedChunks": updated,
        }
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@router.post("/internal/update-chunks")
async def update_chunks(payload: dict[str, Any]) -> dict[str, Any]:
    return {"status": "not_implemented", "payload": payload}
