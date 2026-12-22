# ai-service (FastAPI, Python 3.11 in Docker)

Owns document processing and RAG answering. It writes to Postgres directly (documents, pipeline_events, cost_events) and owns Qdrant.

## Entry points (`src/api/routes.py`)
- `POST /internal/parse/{id}` → `workers/pipeline_orchestrator.run_act1_parse` (background task)
- `POST /internal/process/{id}` → `run_act2_process` (Act 1 also runs it itself when done, `AUTO_INDEX_AFTER_PARSE`, default on)
- `POST /query/answer` → `query/query_orchestrator.answer_question`
- `POST /defect/answer` → `query/defect_workflow.answer_defect_thread`
- `POST /internal/set-repository/{id}`, plus `/cost/*`, `/voice/*`, `/call/*`
- `POST /internal/inspect-pdf` (multipart `file`) → `{ok, pages, encrypted, reason}`; the backend calls it before storing an upload. Act 1 repeats the same check (`services/pdf_inspect.py`, `MAX_PDF_PAGES`, default 100).
- `POST /internal/sync-vehicle-payload/{id}` → copies make/model/year/VIN/warranty type from Postgres onto the document's Qdrant points (`{updated: n}`).

Act 1 and Act 2 start with a compare-and-set in Postgres (Act 1: pending_review upload; Act 2: live (pending_review, reviewer_approved or certified) and not already running), so a duplicate trigger is a no-op. `workers/startup_sweeper.py` re-queues documents a restart left in uploaded/parsing (Act 1) or schema_extraction/embedding (live, Act 2), plus uploads read before 2026-12-22 that were never indexed (pending_review + awaiting_certification, Act 2), once per restart (`pipeline_events.step_key = startup_requeue`; after 3 tries the doc is marked failed). Act 2 marks a document `failed` when nothing was indexed, and labels Qdrant points with the repository Postgres has at upsert time.

These endpoints have no auth. Keep port 8000 private, on the Docker network only.

## Ingestion (Act 2)
Schema extraction (`warranty_schema_extractor`, `schema_extraction_service`) builds `master_schema_json.coverage_components[]`. Chunks come from `warranty_chunk_builder` when that schema has ≥1 row, otherwise from schema/docling/plain text. `coverage_row_validator` re-pairs coded table rows with the description on their own source line and fills mileage limits the row text states. A parallel pass (`extract_exclusions_and_caps`) fills `general_exclusions[]` `{title,text,items[],page}`, `coverage_exclusions[]` `{coverage,coverage_id,items[],text,page}`, row-level `coverage_components[].exclusions[]`, and `applicability.eligibility_caps[]` `{cap_type,max_total_miles,max_age_months,applies_to,text,page,source}`. Then parent-child (`parent_child_builder`) → contextual prefix + embeddings (`embedding_service`) → `qdrant_service.upsert_chunks`.

## Query path (`answer_question`)
greeting/aggregation shortcuts → `intent_classifier` (small LLM) → `defect_workflow.route_specialized_query` → `metadata_filter.extract_metadata_filters` (small LLM) → `retriever.retrieve_chunks` (optional decomposition, code fast-path, hybrid dense+BM25 RRF, table-neighbour expansion, lexical boost, LLM reranker, parent expansion) → `reasoner.reason_over_evidence` (large LLM; prompts in `src/query/prompts/`).

## Models
`SMALL_MODEL` / `LARGE_MODEL` (and `SMALL_REASONING_EFFORT`, default low) come from env. Prices live ONLY in `services/pricing.py` (feeds cost_events and the analytics page). Update it when models change.

## Concurrency
Docling conversions are serialized process-wide (`docling_structure_service._CONVERT_LOCK`). The vehicle fallback only re-OCRs when Docling text is sparse (`OCR_SUPPLEMENT_MIN_CHARS_PER_PAGE`); OpenAI Vision OCR is capped at `OCR_VISION_MAX_PAGES` (15) and recorded as cost stage `ocr_vision`.
Answer endpoints are plain `def` (FastAPI threadpool). Ingestion runs in `_INGEST_POOL` (2 workers) on its own event loop. Never make blocking calls (OpenAI, boto3, httpx sync, SQLAlchemy) inside an `async def` handler. One shared OpenAI client (`services/openai_client.py`) and one shared Qdrant client (`QdrantService` class state).

## Indexing
Act 2 indexes schema-derived chunks AND the PDF's own text chunks (`chunkSource: pdf_text`), so anything extraction missed stays searchable.

## Conventions
- Every LLM call goes through `services/llm_service.LlmService` (cost is recorded there).
- Prompts live in `src/prompts/` (ingestion) and `src/query/prompts/` (query).
- Feature flags live in `config.py` and default to on.
