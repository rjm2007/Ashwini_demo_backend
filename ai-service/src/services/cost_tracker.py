"""Per-call LLM/OCR/embedding cost tracking."""

from __future__ import annotations

import logging
import threading
import time
import uuid
from contextvars import ContextVar
from pydantic import BaseModel

from sqlalchemy import text

from ..database import SessionLocal
from .pricing import estimate_cost_usd

logger = logging.getLogger("cost_tracker")

class RequestUsage(BaseModel):
    total_prompt_tokens: int = 0
    total_completion_tokens: int = 0
    total_usd: float = 0.0
    calls: int = 0
    
_REQUEST_USAGE: ContextVar[RequestUsage | None] = ContextVar("_REQUEST_USAGE", default=None)

# Who a request's spend belongs to (chat session, defect, user). Set once at request start;
# every record_cost call in that request (LLM calls, query embeddings) picks it up.
_COST_TAGS: ContextVar[dict | None] = ContextVar("_COST_TAGS", default=None)


def _uuid_or_none(value) -> str | None:
    """cost_events id columns are uuid: drop anything that is not one instead of failing the insert."""
    if not value:
        return None
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, TypeError, AttributeError):
        return None


def start_request(
    session_id: str | None = None,
    defect_id: str | None = None,
    user_id: str | None = None,
) -> None:
    _REQUEST_USAGE.set(RequestUsage())
    _COST_TAGS.set({
        "session_id": _uuid_or_none(session_id),
        "defect_id": _uuid_or_none(defect_id),
        "user_id": _uuid_or_none(user_id),
    })


def set_cost_tags(**tags) -> None:
    """Add or replace tags for the current request (keys: session_id, defect_id, user_id)."""
    current = dict(_COST_TAGS.get() or {})
    for key, value in tags.items():
        if key in ("session_id", "defect_id", "user_id") and value:
            current[key] = _uuid_or_none(value)
    _COST_TAGS.set(current)


# Migration 013 adds cost_events.defect_id / user_id. Until it has run, insert without them.
_COLUMNS_LOCK = threading.Lock()
_COLUMNS_CACHE: dict = {"ts": 0.0, "cols": set()}
_COLUMNS_TTL = 300.0


def _extra_cost_columns() -> set[str]:
    with _COLUMNS_LOCK:
        if time.time() - _COLUMNS_CACHE["ts"] < _COLUMNS_TTL:
            return _COLUMNS_CACHE["cols"]
    cols: set[str] = set()
    try:
        with SessionLocal() as session:
            rows = session.execute(text(
                "SELECT column_name FROM information_schema.columns "
                "WHERE table_name = 'cost_events' AND column_name IN ('defect_id', 'user_id')"
            )).fetchall()
        cols = {r[0] for r in rows}
    except Exception as exc:
        logger.warning("cost_events column check failed: %s", exc)
    with _COLUMNS_LOCK:
        _COLUMNS_CACHE.update(ts=time.time(), cols=cols)
    return cols

def request_cost_summary() -> dict | None:
    usage = _REQUEST_USAGE.get()
    if not usage:
        return None
    return {
        "prompt_tokens": usage.total_prompt_tokens,
        "completion_tokens": usage.total_completion_tokens,
        "total_tokens": usage.total_prompt_tokens + usage.total_completion_tokens,
        "usd": round(usage.total_usd, 5),
        "calls": usage.calls
    }


def record_cost(
    *,
    stage: str,
    provider: str,
    model: str,
    document_id: str | None = None,
    session_id: str | None = None,
    input_tokens: int | None = None,
    output_tokens: int | None = None,
    units: float | None = None,
    unit_kind: str | None = None,
    defect_id: str | None = None,
    user_id: str | None = None,
) -> float:
    usd = estimate_cost_usd(
        provider=provider,
        model=model,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        units=units,
        unit_kind=unit_kind,
    )

    # Accumulate into the per-request total if one is active
    usage = _REQUEST_USAGE.get()
    if usage and provider == "openai":
        p_tokens = input_tokens or 0
        c_tokens = output_tokens or 0
        usage.total_prompt_tokens += p_tokens
        usage.total_completion_tokens += c_tokens
        usage.calls += 1
        
        usage.total_usd += usd  # same rates as the stored cost_events row
    tags = _COST_TAGS.get() or {}
    session_id = _uuid_or_none(session_id) or tags.get("session_id")
    defect_id = _uuid_or_none(defect_id) or tags.get("defect_id")
    user_id = _uuid_or_none(user_id) or tags.get("user_id")
    params = {
        "document_id": document_id,
        "session_id": session_id,
        "stage": stage,
        "provider": provider,
        "model": model,
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "units": units,
        "unit_kind": unit_kind,
        "usd_cost": usd,
    }
    extra = _extra_cost_columns() if (defect_id or user_id) else set()
    if "defect_id" in extra:
        params["defect_id"] = defect_id
    if "user_id" in extra:
        params["user_id"] = user_id
    try:
        _insert_cost_row(params)
    except Exception as exc:
        # A tag that violates a constraint (e.g. a session id the DB does not know) must not
        # lose the cost row itself: retry once with the request tags stripped.
        stripped = {k: v for k, v in params.items() if k not in ("session_id", "defect_id", "user_id")}
        stripped["session_id"] = None
        try:
            _insert_cost_row(stripped)
            logger.warning("cost_events insert with tags failed, stored untagged: %s", exc)
        except Exception as exc2:
            logger.warning("cost_events insert failed: %s", exc2)
    return usd


def _insert_cost_row(params: dict) -> None:
    columns = ", ".join(params)
    values = ", ".join(f":{k}" for k in params)
    with SessionLocal() as session:
        session.execute(text(f"INSERT INTO cost_events ({columns}) VALUES ({values})"), params)
        session.commit()


def sum_document_cost(document_id: str) -> float:
    with SessionLocal() as session:
        row = session.execute(
            text("SELECT COALESCE(SUM(usd_cost), 0) FROM cost_events WHERE document_id = :id"),
            {"id": document_id},
        ).first()
    return float(row[0] if row else 0)


def sum_session_cost(session_id: str) -> float:
    with SessionLocal() as session:
        row = session.execute(
            text("SELECT COALESCE(SUM(usd_cost), 0) FROM cost_events WHERE session_id = :id"),
            {"id": session_id},
        ).first()
    return float(row[0] if row else 0)
