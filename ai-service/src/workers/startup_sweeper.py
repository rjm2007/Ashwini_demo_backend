"""Re-queue ingestion jobs lost by a restart (BRK-5).

The ingestion queue lives in memory, so a crash or deploy drops queued and running
jobs and leaves their documents in uploaded/parsing (Act 1) or schema_extraction/
embedding (Act 2) forever. Shortly after startup this sweeper re-queues every such
document that nothing in this process has touched since it started (and that is at
least a couple of minutes old). It runs once per process start, so each document is
re-queued at most once per restart. A document that has already been re-queued
STARTUP_SWEEP_MAX_ATTEMPTS times (it probably crashes the service) is marked failed.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone

from sqlalchemy import text

from ..config import settings
from ..database import SessionLocal
from ..services.event_emitter import finish_step, start_step
from .pipeline_orchestrator import ACT1_RUNNING, ACT2_RUNNING, run_act1_parse, run_act2_process

logger = logging.getLogger("startup_sweeper")
logger.setLevel(logging.INFO)

_STARTED_AT = datetime.now(timezone.utc).replace(tzinfo=None)


def _find_stuck() -> list[tuple[str, int, str, int]]:
    """Rows of (id, act, status, previous requeues)."""
    with SessionLocal() as session:
        rows = session.execute(
            text("""
                SELECT d.id::text,
                       CASE WHEN d.processing_status::text = ANY(:act1) THEN 1 ELSE 2 END AS act,
                       d.processing_status::text,
                       (SELECT COUNT(*) FROM pipeline_events p
                         WHERE p.document_id = d.id AND p.step_key = 'startup_requeue') AS tries
                FROM documents d
                WHERE d.updated_at < LEAST(CAST(:started AS timestamp),
                                           (NOW() AT TIME ZONE 'UTC') - make_interval(secs => :min_age))
                  AND (
                        (d.current_repository = 'pending_review'
                         AND d.processing_status::text = ANY(:act1))
                     OR (d.current_repository::text IN ('pending_review', 'reviewer_approved', 'certified')
                         AND d.processing_status::text = ANY(:act2))
                     -- Read before 2026-12-22 but never indexed (indexing used to wait for
                     -- certification): index now so the uploader can use it.
                     OR (d.current_repository::text IN ('pending_review', 'reviewer_approved')
                         AND d.processing_status::text = 'awaiting_certification')
                  )
                ORDER BY d.updated_at
            """),
            {
                "started": _STARTED_AT,
                "min_age": settings.startup_sweep_min_age_s,
                "act1": ["uploaded", *ACT1_RUNNING],
                "act2": list(ACT2_RUNNING),
            },
        ).fetchall()
    return [(r[0], int(r[1]), r[2], int(r[3])) for r in rows]


def sweep_once() -> dict:
    from ..api.routes import is_active, run_in_pool

    requeued, failed, skipped = [], [], []
    for doc_id, act, status, tries in _find_stuck():
        if is_active(act, doc_id):
            skipped.append(doc_id)
            continue
        # Steps the dead process left "running" will never finish: close them.
        with SessionLocal() as session:
            session.execute(
                text("UPDATE pipeline_events SET status = 'failed', "
                     "detail = detail || '{\"interrupted_by_restart\": true}'::jsonb "
                     "WHERE document_id = :id AND status = 'running'"),
                {"id": doc_id},
            )
            session.commit()
        step = start_step(doc_id, act, "recovery", "startup_requeue", "Re-queued after a service restart")
        if tries >= settings.startup_sweep_max_attempts:
            reason = (
                f"Processing was interrupted {tries} times by service restarts. "
                "Re-upload the PDF or ask an engineer to check it."
            )
            with SessionLocal() as session:
                session.execute(
                    text("UPDATE documents SET processing_status = 'failed', error_message = :e, "
                         "updated_at = NOW() WHERE id = :id"),
                    {"e": reason, "id": doc_id},
                )
                session.commit()
            finish_step(step, {"from_status": status, "tries": tries, "action": "marked_failed"}, status="failed")
            failed.append(doc_id)
            continue
        fn = run_act2_process if act == 2 else run_act1_parse
        run_in_pool(act, fn, doc_id, resume=True)
        finish_step(step, {"from_status": status, "act": act, "tries": tries + 1})
        requeued.append(doc_id)
    result = {"requeued": requeued, "marked_failed": failed, "skipped_active": skipped}
    if requeued or failed:
        logger.warning("startup sweeper: %s", result)
    else:
        logger.info("startup sweeper: nothing stuck")
    return result


async def run_startup_sweeper() -> None:
    if not settings.enable_startup_sweeper:
        return
    # Wait until anything orphaned by the restart is at least min_age old, so a single
    # pass covers jobs that died seconds before the restart too.
    await asyncio.sleep(max(settings.startup_sweep_delay_s, settings.startup_sweep_min_age_s))
    try:
        await asyncio.to_thread(sweep_once)
    except Exception:  # pylint: disable=broad-except
        logger.exception("startup sweeper failed")
