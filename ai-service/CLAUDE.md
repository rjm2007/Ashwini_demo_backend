# ai-service (FastAPI, Python 3.11 in Docker)

Owns document processing and RAG answering. It writes to Postgres directly (documents, pipeline_events, cost_events) and owns Qdrant.

## Entry points (`src/api/routes.py`)
- `POST /internal/parse/{id}` → `workers/pipeline_orchestrator.run_act1_parse` (background task)
- `POST /internal/process/{id}` → `run_act2_process` (after certification)
- `POST /query/answer` → `query/query_orchestrator.answer_question`
- `POST /defect/answer` → `query/defect_workflow.answer_defect_thread`
- `POST /internal/set-repository/{id}`, plus `/cost/*`, `/voice/*`, `/call/*`

These endpoints have no auth. Keep port 8000 private, on the Docker network only.

## Ingestion (Act 2)
Schema extraction (`warranty_schema_extractor`, `schema_extraction_service`) builds `master_schema_json.coverage_components[]`. Chunks come from `warranty_chunk_builder` when that schema has ≥1 row, otherwise from schema/docling/plain text. Then parent-child (`parent_child_builder`) → contextual prefix + embeddings (`embedding_service`) → `qdrant_service.upsert_chunks`.

## Query path (`answer_question`)
greeting/aggregation shortcuts → `intent_classifier` (small LLM) → `defect_workflow.route_specialized_query` → `metadata_filter.extract_metadata_filters` (small LLM) → `retriever.retrieve_chunks` (optional decomposition, code fast-path, hybrid dense+BM25 RRF, table-neighbour expansion, lexical boost, LLM reranker, parent expansion) → `reasoner.reason_over_evidence` (large LLM; prompts in `src/query/prompts/`).

## Models
`SMALL_MODEL` / `LARGE_MODEL` (and `SMALL_REASONING_EFFORT`, default low) come from env. Prices live ONLY in `services/pricing.py` (feeds cost_events and the analytics page). Update it when models change.

## Concurrency
Answer endpoints are plain `def` (FastAPI threadpool). Ingestion runs in `_INGEST_POOL` (2 workers) on its own event loop. Never make blocking calls (OpenAI, boto3, httpx sync, SQLAlchemy) inside an `async def` handler. One shared OpenAI client (`services/openai_client.py`) and one shared Qdrant client (`QdrantService` class state).

## Indexing
Act 2 indexes schema-derived chunks AND the PDF's own text chunks (`chunkSource: pdf_text`), so anything extraction missed stays searchable.

## Conventions
- Every LLM call goes through `services/llm_service.LlmService` (cost is recorded there).
- Prompts live in `src/prompts/` (ingestion) and `src/query/prompts/` (query).
- Feature flags live in `config.py` and default to on.
