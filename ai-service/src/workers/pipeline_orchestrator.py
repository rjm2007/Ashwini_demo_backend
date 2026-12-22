"""Two-act pipeline: Act 1 on upload, Act 2 on certify."""

from __future__ import annotations

import json
import logging
from pathlib import Path

from sqlalchemy import text

from ..config import settings
from ..database import SessionLocal
from ..services.chunking_service import chunk_pages_flat, chunk_text
from ..services.coverage_row_parser import parse_chunk_structured_meta
from ..services.docling_structure_service import check_health, parse_structured
from ..services.embedding_service import prepare_chunks_for_upsert
from ..services.warranty_code_utils import extract_warranty_codes
from ..services.event_emitter import finish_step, start_step
from ..services.ocr_service import OcrService
from ..services.cost_tracker import record_cost
from ..services.parent_child_builder import build_parent_child_chunks
from ..services.qdrant_service import QdrantService
from ..services.warranty_chunk_builder import build_warranty_chunks, has_usable_warranty_schema
from ..services.schema_chunk_builder import build_schema_chunks, has_usable_schema
from ..services.section_classifier import classify_sections
from ..services.s3_service import S3Service
from ..services.strategic_chunker import parse_vin_chassis_from_text
from ..services.vehicle_fallback_service import run_vehicle_fallback
from ..services.vehicle_values import clean_vehicle_text, clean_vehicle_year, year_has_vehicle_evidence
from ..services.pdf_inspect import inspect_pdf_bytes
from ..services.source_pages import correct_source_pages

logger = logging.getLogger("pipeline")
logger.setLevel(logging.INFO)


async def _update_status(document_id: str, status: str, error: str | None = None) -> None:
    with SessionLocal() as session:
        session.execute(
            text("""
                UPDATE documents
                SET processing_status = CAST(:status AS processing_status),
                    error_message = :err,
                    updated_at = NOW()
                WHERE id = :id
            """),
            {"status": status, "err": error, "id": document_id},
        )
        session.commit()


# Act 1 / Act 2 statuses that mean "a job is working on this document right now".
ACT1_RUNNING = ("parsing", "structuring", "classifying", "ocr_in_progress")
ACT2_RUNNING = ("schema_extraction", "embedding")


def _claim_act1(document_id: str, resume: bool) -> str | None:
    """Compare-and-set start of Act 1. Returns the s3_path, or None when the document
    is not a pending upload waiting for parsing (or another job already runs it)."""
    allowed = ["uploaded", "failed"] + (list(ACT1_RUNNING) if resume else [])
    with SessionLocal() as session:
        row = session.execute(
            text("""
                UPDATE documents
                SET processing_status = 'parsing', error_message = NULL, updated_at = NOW()
                WHERE id = :id
                  AND current_repository = 'pending_review'
                  AND processing_status::text = ANY(:allowed)
                RETURNING s3_path
            """),
            {"id": document_id, "allowed": allowed},
        ).first()
        session.commit()
    return row[0] if row else None


def _claim_act2(document_id: str, resume: bool) -> bool:
    """Compare-and-set start of Act 2, never twice at once. Runs for any live upload
    (not rejected or archived): an uploader may use their own warranty before review
    (client decision 2026-12-22); review only decides whether it is shared."""
    blocked = [] if resume else list(ACT2_RUNNING)
    with SessionLocal() as session:
        row = session.execute(
            text("""
                UPDATE documents
                SET processing_status = 'schema_extraction', error_message = NULL, updated_at = NOW()
                WHERE id = :id
                  AND current_repository::text IN ('pending_review', 'reviewer_approved', 'certified')
                  AND NOT (processing_status::text = ANY(:blocked))
                  -- Never index a document that has not been read yet (Act 1 not done).
                  AND processing_status::text NOT IN ('uploaded', 'parsing', 'structuring', 'classifying', 'ocr_in_progress')
                RETURNING id
            """),
            {"id": document_id, "blocked": blocked},
        ).first()
        session.commit()
    return bool(row)


def _is_shutdown_error(exc: BaseException | None) -> bool:
    """The service is stopping (deploy/restart): leave the status as is, so the
    startup sweeper re-queues the job, instead of marking the document failed."""
    msg = str(exc or "").lower()
    return "interpreter shutdown" in msg or "after shutdown" in msg


def _indexed_points(document_id: str) -> int | None:
    from qdrant_client.models import FieldCondition, Filter, MatchValue

    try:
        return QdrantService().client.count(
            collection_name=settings.qdrant_collection,
            count_filter=Filter(must=[FieldCondition(key="documentId", match=MatchValue(value=document_id))]),
            exact=True,
        ).count
    except Exception:  # pylint: disable=broad-except
        return None


def _current_repository(document_id: str) -> str | None:
    with SessionLocal() as session:
        row = session.execute(
            text("SELECT current_repository::text FROM documents WHERE id = :id"),
            {"id": document_id},
        ).first()
    return row[0] if row else None


async def run_act1_parse(document_id: str, s3_path: str | None = None, resume: bool = False) -> None:
    """ACT 1: parse → tree → classify → awaiting_certification (no embeddings)."""
    from ..services.cost_tracker import start_request, request_cost_summary
    start_request()
    claimed_path = _claim_act1(document_id, resume)
    if not claimed_path:
        logger.warning("[%s] ACT 1 SKIP: not a pending upload waiting for parsing, or already running", document_id)
        return
    s3_path = s3_path or claimed_path
    logger.info("[%s] ACT 1 START", document_id)
    s3 = S3Service()

    try:
        step = start_step(document_id, 1, "parse", "pdf_received", "PDF received")
        pdf_bytes = await s3.download_bytes(s3_path)
        # Same checks as /internal/inspect-pdf: refuse unreadable, password-protected
        # and over-long PDFs before Docling or OCR spend anything on them.
        check = inspect_pdf_bytes(pdf_bytes)
        if not check["ok"]:
            finish_step(step, {"s3_path": s3_path, **check}, status="failed")
            await _update_status(document_id, "failed", error=check["reason"])
            logger.warning("[%s] ACT 1 REFUSED: %s", document_id, check["reason"])
            return
        finish_step(step, {"s3_path": s3_path, "pages": check["pages"], "encrypted": check["encrypted"]})

        step = start_step(document_id, 1, "parse", "docling_parse", "Parsing document (Docling)")
        structured: dict
        try:
            if settings.parser_primary in ("docling_structured", "auto") and check_health().get("ok"):
                structured = parse_structured(pdf_bytes)
            else:
                raise RuntimeError("Docling structured parser unavailable")
            await s3.upload_json(f"processing-artifacts/{document_id}/structure.json", structured)
            finish_step(
                step,
                {
                    "pages": len(structured.get("pages_text", [])),
                    "tables": structured.get("table_count", 0),
                    "headings": len(structured.get("headings", [])),
                    "processing_time_s": round(structured.get("processing_time") or 0, 2),
                },
            )
            page_count = len(structured.get("pages_text", [])) or structured.get("page_count") or 0
            if page_count:
                record_cost(
                    stage="ocr_docling",
                    provider="docling",
                    model="docling-ocr",
                    document_id=document_id,
                    units=float(page_count),
                    unit_kind="page",
                )
        except Exception as exc:
            logger.warning("[%s] Docling failed, OCR fallback: %s", document_id, exc)
            ocr = OcrService()
            ocr_result = ocr.run_ocr(s3_path, document_id=document_id)
            pages = ocr_result.get("pages", [])
            plain = "\n".join(p.get("text", "") for p in pages)
            structured = {
                "pages_text": pages,
                "plain_text": plain,
                "md_content": "",
                "hierarchy": [],
                "headings": [],
                "tables": [],
                "table_count": 0,
                "page_count": len(pages),
                "processing_time": 0,
            }
            await s3.upload_json(f"processing-artifacts/{document_id}/structure.json", structured)
            tier = ocr_result.get("ocr_tier")
            total_pages = check.get("pages") or 0
            detail = {"pages": len(pages), "fallback": "ocr", "ocr_tier": tier, "error": str(exc)[:200]}
            if total_pages and len(pages) < total_pages:
                # e.g. OpenAI Vision is capped at OCR_VISION_MAX_PAGES: say so, the
                # reviewer must know the rest of the PDF was not read.
                detail["partial"] = f"only {len(pages)} of {total_pages} pages were read"
                logger.warning("[%s] OCR fallback read only %d of %d pages", document_id, len(pages), total_pages)
            finish_step(step, detail)
            # Vision and Docling record their own cost; only Textract is billed per page here.
            if pages and tier == "textract":
                record_cost(
                    stage="ocr_fallback",
                    provider="textract",
                    model="ocr",
                    document_id=document_id,
                    units=float(len(pages)),
                    unit_kind="page",
                )

        step = start_step(document_id, 1, "structure", "document_tree", "Building document tree")
        await _update_status(document_id, "structuring")
        doc_tree = structured.get("hierarchy", [])
        with SessionLocal() as session:
            session.execute(
                text("UPDATE documents SET document_tree_json = CAST(:tree AS jsonb), updated_at = NOW() WHERE id = :id"),
                {"tree": json.dumps(doc_tree), "id": document_id},
            )
            session.commit()
        finish_step(step, {"tree_nodes": len(doc_tree)})

        step = start_step(document_id, 1, "classify", "section_classify", "Classifying sections")
        await _update_status(document_id, "classifying")
        doc_type = "generic_document"
        preset_type: str | None = None
        with SessionLocal() as session:
            preset = session.execute(
                text("SELECT document_type FROM documents WHERE id = :id"),
                {"id": document_id},
            ).first()
            if preset and preset[0]:
                preset_type = str(preset[0])
        try:
            if settings.enable_section_classification:
                classify_result = classify_sections(
                    document_id=document_id,
                    document_tree=doc_tree,
                    headings=structured.get("headings", []),
                    tables=structured.get("tables", []),
                    md_content=structured.get("md_content", ""),
                    plain_text=structured.get("plain_text", ""),
                )
                doc_type = classify_result.get("document_type", "generic_document")
                # Persist enriched_sections into the structure artifact
                structured["enriched_sections"] = classify_result.get("enriched_sections", [])
                structured["enriched_tree"] = classify_result.get("enriched_tree", [])
                await s3.upload_json(f"processing-artifacts/{document_id}/structure.json", structured)
                finish_step(
                    step,
                    {
                        "document_type": doc_type,
                        "sections_labeled": len(classify_result.get("section_labels", [])),
                    },
                )
            else:
                finish_step(step, {"document_type": doc_type, "skipped": True})
        except Exception as exc:
            finish_step(step, {"error": str(exc)[:300]}, status="failed")

        step = start_step(document_id, 1, "classify", "type_detect", "Detecting document type")
        finish_step(step, {"document_type": doc_type})

        step = start_step(
            document_id,
            1,
            "parse",
            "vehicle_llm_fallback",
            "Recovering vehicle fields (regex + LLM)",
        )
        try:
            fallback_detail = run_vehicle_fallback(
                document_id, structured, doc_type, s3_path=s3_path
            )
            finish_step(step, fallback_detail)
        except Exception as exc:
            logger.warning("[%s] Vehicle fallback failed: %s", document_id, exc)
            finish_step(step, {"error": str(exc)[:300], "required_missing": True}, status="failed")

        await _update_status(document_id, "awaiting_certification")
        cost_sum = request_cost_summary()
        if cost_sum:
            with SessionLocal() as session:
                session.execute(
                    text("""UPDATE documents 
                            SET metadata_json = COALESCE(metadata_json, '{}'::jsonb) || jsonb_build_object('processing_cost_act1', CAST(:cost AS jsonb))
                            WHERE id = :id"""),
                    {"cost": json.dumps(cost_sum), "id": document_id}
                )
                session.commit()
        await s3.upload_json(
            f"processing-artifacts/{document_id}/act1_complete.json",
            {"document_type": doc_type, "tree_nodes": len(doc_tree)},
        )
        logger.info("[%s] ACT 1 COMPLETE → awaiting_certification", document_id)
    except Exception as exc:
        if _is_shutdown_error(exc):
            logger.warning("[%s] ACT 1 interrupted by shutdown; the startup sweeper will resume it", document_id)
            return
        logger.exception("[%s] ACT 1 FATAL: %s", document_id, exc)
        await _update_status(document_id, "failed", error=str(exc))
        return

    # Index straight away, so the uploader can use the warranty for their own
    # defects while it waits for review. Certification only flips the Qdrant
    # repository label afterwards; it does not index again.
    if settings.auto_index_after_parse:
        await run_act2_process(document_id)


async def run_act2_process(document_id: str, resume: bool = False) -> None:
    """ACT 2: schema extraction followed by schema-aware embedding."""
    from ..services.cost_tracker import start_request, request_cost_summary
    start_request()
    if not _claim_act2(document_id, resume):
        logger.warning("[%s] ACT 2 SKIP: rejected/archived, or Act 2 already running", document_id)
        return
    logger.info("[%s] ACT 2 START", document_id)
    s3 = S3Service()

    try:
        structure_json = await s3.download_json(f"processing-artifacts/{document_id}/structure.json")
    except Exception as exc:
        logger.error("[%s] ACT 2: cannot load Act 1 artifacts: %s", document_id, exc)
        with SessionLocal() as session:
            row = session.execute(
                text("SELECT s3_path FROM documents WHERE id = :id"),
                {"id": document_id},
            ).first()
        if not row:
            await _update_status(document_id, "failed", error="No structure artifact")
            return
        pdf_bytes = await s3.download_bytes(row[0])
        structure_json = parse_structured(pdf_bytes)

    md_content = structure_json.get("md_content", "")
    plain_text = structure_json.get("plain_text", "")
    pages_text = structure_json.get("pages_text", [])
    page_count = structure_json.get("page_count")

    with SessionLocal() as session:
        row = session.execute(
            text("SELECT document_type, s3_path, make, model, year, metadata_json, original_filename FROM documents WHERE id = :id"),
            {"id": document_id},
        ).first()
    document_type = (row[0] if row else None) or "generic_document"
    s3_path = row[1] if row else ""
    filename = row[6] if row else ""
    
    existing_vehicle = {}
    if row:
        existing_vehicle["make"] = row[2]
        existing_vehicle["model"] = row[3]
        existing_vehicle["model_year"] = row[4]
        meta = row[5] or {}
        if isinstance(meta, dict):
            existing_vehicle["vin"] = meta.get("vin")
            existing_vehicle["chassis_id"] = meta.get("chassis_id")

    # Load sections from structure artifact for per-section extraction
    enriched_sections = structure_json.get("enriched_sections") or structure_json.get("sections", [])
    full_texts = structure_json.get("full_texts", [])

    try:
        schema_err = None
        embed_err = None
        schema_ok = False
        upserted = 0
        try:
            schema_ok = await _run_schema_pipeline(
                document_id,
                document_type,
                md_content,
                plain_text,
                page_count,
                tables_text=structure_json.get("tables_text", ""),
                structured_tables=structure_json.get("structured_tables", []),
                sections=enriched_sections,
                full_texts=full_texts,
                existing_vehicle=existing_vehicle,
                filename=filename,
                pages_text=pages_text,
            )
        except Exception as exc:
            schema_err = exc
            logger.error("[%s] Schema pipeline failed: %s", document_id, exc)

        try:
            await _update_status(document_id, "embedding")
            upserted = await _run_embedding_pipeline(document_id, s3_path, pages_text, plain_text)
        except Exception as exc:
            embed_err = exc
            logger.error("[%s] Embedding pipeline failed: %s", document_id, exc)

        if _is_shutdown_error(schema_err) or _is_shutdown_error(embed_err):
            logger.warning("[%s] ACT 2 interrupted by shutdown; the startup sweeper will resume it", document_id)
            return

        if embed_err and not schema_err and not _indexed_points(document_id):
            reason = f"Indexing failed and nothing searchable is stored for this PDF: {str(embed_err)[:200]}"
            logger.error("[%s] ACT 2: %s", document_id, reason)
            await _update_status(document_id, "failed", error=reason)
            return

        if not embed_err and upserted == 0:
            # Nothing searchable was indexed: a driver must never be offered this
            # warranty in the defect panel (certified + processing_complete).
            reason = (
                "No searchable content was indexed from this PDF"
                + ("" if schema_ok else " and the coverage table could not be extracted")
                + ". Check the file (scanned or empty pages) and re-upload it."
            )
            logger.error("[%s] ACT 2: %s", document_id, reason)
            await _update_status(document_id, "failed", error=reason)
            return

        if schema_err and embed_err:
            logger.error("[%s] BOTH pipelines failed: schema=%s embed=%s",
                         document_id, schema_err, embed_err)
            await _update_status(document_id, "failed", error=f"schema:{schema_err}; embed:{embed_err}")
        elif schema_err:
            logger.error("[%s] Schema pipeline failed: %s — embedding completed", document_id, schema_err)
            await _update_status(document_id, "processing_complete", error=f"schema:{schema_err}")
        elif embed_err:
            logger.error("[%s] Embedding pipeline failed: %s — schema completed", document_id, embed_err)
            await _update_status(document_id, "processing_complete", error=f"embed:{embed_err}")
        else:
            cost_sum = request_cost_summary()
            if cost_sum:
                with SessionLocal() as session:
                    session.execute(
                        text("""UPDATE documents 
                                SET metadata_json = COALESCE(metadata_json, '{}'::jsonb) || jsonb_build_object('processing_cost', CAST(:cost AS jsonb))
                                WHERE id = :id"""),
                        {"cost": json.dumps(cost_sum), "id": document_id}
                    )
                    session.commit()
            await _update_status(document_id, "processing_complete")
        logger.info("[%s] ACT 2 COMPLETE", document_id)
    except Exception as exc:
        if _is_shutdown_error(exc):
            logger.warning("[%s] ACT 2 interrupted by shutdown; the startup sweeper will resume it", document_id)
            return
        logger.exception("[%s] ACT 2 FATAL: %s", document_id, exc)
        await _update_status(document_id, "failed", error=str(exc))


def _merge_exclusions(primary: list, extra: list) -> list[dict]:
    """One shape for general_exclusions: {title, text, items[], page}."""
    out: list[dict] = []
    seen: set[str] = set()
    for item in list(primary) + list(extra):
        if isinstance(item, str):
            item = {"title": "Exclusion", "text": item, "items": [], "page": None}
        if not isinstance(item, dict):
            continue
        item = {
            "title": item.get("title") or "Exclusion",
            "text": item.get("text") or "",
            "items": list(item.get("items") or []),
            "page": item.get("page"),
        }
        key = (item["text"] or item["title"]).strip().lower()[:120]
        if key in seen:
            continue
        seen.add(key)
        out.append(item)
    return out


async def _run_schema_pipeline(
    document_id: str,
    document_type: str,
    md_content: str,
    plain_text: str,
    page_count: int | None,
    tables_text: str = "",
    structured_tables: list[dict] | None = None,
    sections: list[dict] | None = None,
    full_texts: list[dict] | None = None,
    existing_vehicle: dict | None = None,
    filename: str = "",
    pages_text: list[dict] | None = None,
) -> bool:
    import asyncio
    from ..services.warranty_schema_extractor import (
        attach_coverage_exclusions, extract_coverage_components, extract_exclusions_and_caps, extract_profile,
    )
    from ..services.warranty_normalizer import normalize_warranty_schema, compute_completeness, compute_required_fields_missing
    from ..services.schema_validator import validate_warranty_schema
    from ..services.cost_tracker import sum_document_cost

    if not settings.enable_schema_pipeline:
        return False

    step = start_step(document_id, 2, "schema", "schema_profile", "Extracting document profile")
    try:
        profile = extract_profile(
            document_id,
            md_content=md_content,
            plain_text=plain_text,
            filename=filename,
        )
        finish_step(step, {
            "make": (profile.get("applicability") or {}).get("make"),
            "program": (profile.get("warranty_program") or {}).get("program_name"),
            "stage_cost_usd": sum_document_cost(document_id),
        })
    except Exception as exc:
        finish_step(step, {"error": str(exc)[:300]}, status="failed")
        raise

    region_hint = profile.pop("coverage_region_hint", "") or ""
    step = start_step(document_id, 2, "schema", "schema_coverage", "Extracting coverage components")
    # Exclusions / eligibility caps (TE-2, TE-7) run in parallel with the coverage pass.
    exclusions_task = asyncio.create_task(asyncio.to_thread(
        extract_exclusions_and_caps, document_id,
        # tables_text too: exclusion lists ("NON-WARRANTABLE ...") are often tables
        "\n\n".join(t for t in (plain_text or md_content, tables_text) if t), pages_text,
    ))
    try:
        coverage_payload = await asyncio.to_thread(
            extract_coverage_components,
            document_id,
            md_content=md_content,
            plain_text=plain_text,
            tables_text=tables_text,
            structured_tables=structured_tables,
            region_hint=region_hint,
        )
        finish_step(step, {
            "coverage_count": len(coverage_payload.get("coverage_components") or []),
            "source": coverage_payload.get("source", "llm"),
            "row_check": coverage_payload.get("row_check") or {},
            "stage_cost_usd": sum_document_cost(document_id),
        })
    except Exception as exc:
        finish_step(step, {"error": str(exc)[:300]}, status="failed")
        exclusions_task.cancel()
        raise

    step = start_step(document_id, 2, "schema", "schema_exclusions", "Extracting exclusions and eligibility caps")
    try:
        excl = await exclusions_task
    except Exception as exc:  # pylint: disable=broad-except
        excl = {"general_exclusions": [], "general_conditions": [], "coverage_exclusions": [], "eligibility_caps": []}
        logger.warning("[%s] exclusions pass failed: %s", document_id, exc)
    rows = coverage_payload.get("coverage_components") or []
    unmatched = attach_coverage_exclusions(rows, excl.get("coverage_exclusions") or [])
    finish_step(step, {
        "general_exclusions": len(excl.get("general_exclusions") or []),
        "coverage_exclusions": len(excl.get("coverage_exclusions") or []),
        "rows_with_exclusions": sum(1 for r in rows if r.get("exclusions")),
        "unmatched_coverage_exclusions": len(unmatched),
        "eligibility_caps": excl.get("eligibility_caps") or [],
    })

    applicability = dict(profile.get("applicability") or {})
    # TE-7: document-level caps (e.g. "warranty expires at 1,000,000 total miles").
    applicability["eligibility_caps"] = excl.get("eligibility_caps") or []
    schema: dict = {
        "document": profile.get("document") or {},
        "warranty_program": profile.get("warranty_program") or {},
        "asset_context": profile.get("asset_context") or {},
        "applicability": applicability,
        "coverage_components": rows,
        "general_conditions": (coverage_payload.get("general_conditions") or [])
        + (excl.get("general_conditions") or []),
        # TE-2: whole-document exclusions; per-coverage ones are on each row ("exclusions")
        # and listed in coverage_exclusions (with the coverage_id they were matched to).
        "general_exclusions": _merge_exclusions(
            excl.get("general_exclusions") or [], coverage_payload.get("general_exclusions") or [],
        ),
        "coverage_exclusions": excl.get("coverage_exclusions") or [],
        "source_references": [],
        "extraction_notes": list(coverage_payload.get("extraction_notes") or []),
    }
    if coverage_payload.get("source") == "table_bridge":
        schema["extraction_notes"].append("Coverage rows extracted deterministically from Docling tables.")

    step = start_step(document_id, 2, "schema", "schema_normalize", "Normalizing warranty schema")
    try:
        schema = normalize_warranty_schema(
            schema,
            filename=filename,
            existing_vehicle=existing_vehicle,
        )
        completeness = compute_completeness(schema)
        required_missing = compute_required_fields_missing(schema)
        finish_step(step, {
            "completeness": completeness,
            "coverage_count": len(schema.get("coverage_components") or []),
            "required_missing": required_missing,
        })
    except Exception as exc:
        finish_step(step, {"error": str(exc)[:300]}, status="failed")
        raise

    step = start_step(document_id, 2, "schema", "schema_validate", "Validating schema contract")
    ok, errors = validate_warranty_schema(schema)
    if not ok:
        schema.setdefault("extraction_notes", []).extend(errors)
    finish_step(step, {"valid": ok, "errors": errors[:5]})

    fixed_pages = correct_source_pages(schema.get("coverage_components") or [], pages_text)
    if fixed_pages:
        logger.info("[%s] corrected page numbers on %d coverage rows", document_id, fixed_pages)

    step = start_step(document_id, 2, "schema", "schema_save", "Saving master schema to database")
    asset = schema.get("asset_context") or {}
    applicability = schema.get("applicability") or {}
    make_val = applicability.get("make") or asset.get("make")
    models = applicability.get("models") or []
    model_val = asset.get("model") or (models[0] if models else None)
    year_val = None
    years = applicability.get("model_years") or {}
    if isinstance(years, dict):
        specific = years.get("specific_years") or []
        if specific:
            year_val = specific[0]
        elif years.get("from"):
            year_val = years.get("from")

    make_val, model_val, year_val = (
        clean_vehicle_text(make_val), clean_vehicle_text(model_val), clean_vehicle_year(year_val)
    )
    if year_val and not year_has_vehicle_evidence(year_val, plain_text or md_content, make_val, model_val):
        logger.info("[%s] schema year %s has no model-year evidence; not used", document_id, year_val)
        year_val = None

    # One maker's warranty for several model years ("2019-2023 Model Year").
    from ..services.vehicle_values import find_model_year_range
    year_range = find_model_year_range(
        plain_text or md_content or "",
        (years.get("from"), years.get("to")) if isinstance(years, dict) else None,
    )
    if year_range:
        logger.info("[%s] model-year range %s-%s found in the document", document_id, *year_range)
    # The plan's own purchase date, written in an Extended warranty (used when the uploader left it empty).
    from ..services.vehicle_values import find_plan_purchase_date
    plan_date = find_plan_purchase_date(plain_text or md_content or "")

    from sqlalchemy import text as sqla_text
    with SessionLocal() as session:
        session.execute(
            sqla_text("""
                UPDATE documents
                SET master_schema_json      = CAST(:schema AS jsonb),
                    completeness            = :comp,
                    required_fields_missing = :req,
                    -- Act 2 runs after a human approved the metadata: reviewed values
                    -- win, extraction only fills fields that are still empty.
                    make                    = COALESCE(NULLIF(make, ''), :make),
                    model                   = COALESCE(NULLIF(model, ''), :model),
                    -- A model-year range found in the PDF widens a Regular upload that is
                    -- still in review, when its year (if any) is inside the range and nobody
                    -- set a range yet. Certified ones are never changed here.
                    year                    = CASE WHEN CAST(:rfrom AS int) IS NOT NULL AND year_to IS NULL
                                                    AND warranty_kind = 'regular'
                                                    AND current_repository = 'pending_review'
                                                    AND (year IS NULL OR year BETWEEN CAST(:rfrom AS int) AND CAST(:rto AS int))
                                                   THEN CAST(:rfrom AS int)
                                                   ELSE COALESCE(year, :year) END,
                    year_to                 = CASE WHEN CAST(:rfrom AS int) IS NOT NULL AND year_to IS NULL
                                                    AND warranty_kind = 'regular'
                                                    AND current_repository = 'pending_review'
                                                    AND (year IS NULL OR year BETWEEN CAST(:rfrom AS int) AND CAST(:rto AS int))
                                                   THEN CAST(:rto AS int)
                                                   ELSE year_to END,
                    owner_purchase_date     = CASE WHEN warranty_kind = 'extended' AND owner_purchase_date IS NULL
                                                   THEN CAST(:pdate AS date) ELSE owner_purchase_date END,
                    metadata_json           = CAST(:meta AS jsonb)
                                              || COALESCE(metadata_json, '{}'::jsonb),
                    updated_at              = NOW()
                WHERE id = :id
            """),
            {
                "schema": json.dumps(schema),
                "comp": completeness,
                "req": required_missing,
                "make": make_val,
                "model": model_val,
                "year": year_val,
                "rfrom": year_range[0] if year_range else None,
                "rto": year_range[1] if year_range else None,
                "pdate": plan_date,
                "meta": json.dumps({k: v for k, v in {
                    "vin": asset.get("vin"),
                    "chassis_id": asset.get("chassis_id"),
                    "unit_number": asset.get("unit_number"),
                }.items() if v}),
                "id": document_id,
            },
        )
        session.commit()
    finish_step(step, {
        "coverage_count": len(schema.get("coverage_components") or []),
        "required_missing": required_missing,
        "valid": ok,
    })
    return ok


async def _run_embedding_pipeline(
    document_id: str,
    s3_path: str,
    pages_text: list,
    plain_text: str,
) -> int:
    from ..services.cost_tracker import sum_document_cost

    with SessionLocal() as session:
        row = session.execute(
            text(
                "SELECT make, model, year, warranty_type, country, metadata_json, "
                "document_type, master_schema_json "
                "FROM documents WHERE id = :id"
            ),
            {"id": document_id},
        ).first()
    metadata: dict = {}
    master: dict = {}
    if row:
        metadata = {
            "make": row[0],
            "model": row[1],
            "year": row[2],
            "warrantyType": row[3],
            "country": row[4],
        }
        raw_meta = row[5] or {}
        if isinstance(raw_meta, dict):
            if raw_meta.get("vin"):
                metadata["vin"] = raw_meta["vin"]
            if raw_meta.get("chassis_id"):
                metadata["chassisId"] = raw_meta["chassis_id"]
            if raw_meta.get("unit_number"):
                metadata["unit_number"] = raw_meta["unit_number"]
        # row[6] (document_type) is not needed here
        if isinstance(row[7], dict):
            master = row[7]

    if not metadata.get("vin") and plain_text:
        parsed = parse_vin_chassis_from_text(plain_text)
        if parsed.get("vin"):
            metadata["vin"] = parsed["vin"]
        if parsed.get("chassis_id"):
            metadata["chassisId"] = parsed["chassis_id"]


    step = start_step(document_id, 2, "embedding", "chunk_generate", "Generating chunks")
    try:
        if has_usable_warranty_schema(master):
            flat = build_warranty_chunks(master, metadata, document_id)
            source = "warranty_schema"
        elif has_usable_schema(master):
            flat = build_schema_chunks(master, metadata, document_id)
            source = "schema"
        elif pages_text:
            flat = chunk_pages_flat(pages_text)
            source = "docling_tables"
        else:
            flat = chunk_text(plain_text)
            source = "plain_text"

        # Schema chunks only hold what extraction captured. Index the document's
        # own text as well, so clauses the extractor missed (conditions, waiting
        # periods, deductibles, claim steps) stay retrievable and citable.
        if source in ("warranty_schema", "schema"):
            text_chunks = chunk_pages_flat(pages_text) if pages_text else chunk_text(plain_text)
            for chunk in text_chunks:
                chunk["chunkSource"] = "pdf_text"
                if not chunk.get("coverageCodes"):
                    chunk["coverageCodes"] = extract_warranty_codes(chunk.get("chunkText") or "")
            flat = flat + text_chunks
            source = f"{source}+pdf_text"

        invoice_profile = (master.get("profiles", {}) or {}).get("repair_invoice", {})
        if invoice_profile.get("line_items") or invoice_profile.get("totals"):
            from ..services.invoice_chunk_builder import build_invoice_chunks

            inv_chunks = build_invoice_chunks(invoice_profile, metadata, document_id)
            flat = flat + inv_chunks
            source = f"{source}+invoice"
            logger.info("[%s] appended %d invoice chunks", document_id, len(inv_chunks))

        if settings.enable_parent_child:
            chunks = build_parent_child_chunks(flat, document_id)
        else:
            chunks = flat
        finish_step(step, {"chunk_count": len(chunks), "source": source})
    except Exception as exc:
        finish_step(step, {"error": str(exc)[:300]}, status="failed")
        raise

    step = start_step(document_id, 2, "embedding", "metadata_enrich", "Enriching metadata")
    qdrant = QdrantService()
    filename = Path(s3_path).name if s3_path else f"{document_id}.pdf"
    chunks = prepare_chunks_for_upsert(
        chunks,
        plain_text,
        enable_contextual=settings.enable_contextual_retrieval,
        enable_sparse=qdrant.hybrid,
        document_id=document_id,
    )
    enriched = []
    for chunk in chunks:
        item = dict(chunk)
        if not item.get("structuredMeta"):
            item["structuredMeta"] = parse_chunk_structured_meta(item)
        item["documentId"] = document_id
        item["filename"] = filename
        payload_extra = {
            "make": metadata.get("make"),
            "model": metadata.get("model"),
            "year": metadata.get("year"),
            "country": metadata.get("country"),
            "warrantyType": metadata.get("warrantyType"),
            "vin": metadata.get("vin"),
            "chassisId": metadata.get("chassisId"),
        }
        meta = item.get("structuredMeta") or {}
        if isinstance(meta, dict):
            for key in (
                "coverage_id", "coverage_type", "system", "subsystem",
                "component_group", "asset_category", "mileage_limit", "mileage_unit",
            ):
                if meta.get(key) is not None:
                    payload_extra[key] = meta[key]
        item.update(payload_extra)
        enriched.append(item)
    finish_step(step, {"enriched": len(enriched)})

    step = start_step(document_id, 2, "embedding", "embed_generate", "Creating embeddings (OpenAI)")
    finish_step(step, {
        "chunks": len(enriched),
        "model": "text-embedding-3-small",
        "stage_cost_usd": sum_document_cost(document_id),
    })

    step = start_step(document_id, 2, "embedding", "qdrant_index", "Indexing (Qdrant)")
    try:
        # Use the repository Postgres has NOW, not "certified": the document may have
        # been archived or rejected while Act 2 ran.
        repo_before = _current_repository(document_id) or "certified"
        for item in enriched:
            item["repository"] = repo_before
        qdrant.upsert_chunks(document_id, enriched)
        repo_after = _current_repository(document_id) or repo_before
        flipped = None
        if repo_after != repo_before:
            flipped = qdrant.update_repository(document_id, repo_after)
            logger.warning("[%s] repository changed during indexing %s -> %s; relabelled %s points",
                           document_id, repo_before, repo_after, flipped)
        finish_step(step, {
            "upserted": len(enriched),
            "repository": repo_after,
            **({"relabelled": flipped} if flipped is not None else {}),
            "collection": settings.qdrant_collection,
        })
    except Exception as exc:
        finish_step(step, {"error": str(exc)[:300]}, status="failed")
        raise
    return len(enriched)
