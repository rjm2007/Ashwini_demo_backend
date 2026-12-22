# Backend repo (Ashwini_demo_backend)

Deployed to AWS EC2 with Docker Compose (see `../../Deployment.md`). Branch: `main`.

## Services (docker-compose.yml)
| Container | Port | What |
|---|---|---|
| warranty-postgres | 5432 | Postgres. Only `infra/postgres/init.sql` runs on an empty volume |
| warranty-qdrant | 6333/6334 | Vector DB. Collection `warranty_chunks`: dense (text-embedding-3-small, 1536) + BM25 sparse, fused with RRF |
| warranty-backend | 3001 | NestJS API: auth, upload, review/certify, chat, defects, calls, cost proxy. See `backend/CLAUDE.md` |
| warranty-docling | 5001 | PDF → structured layout/tables |
| warranty-ai-service | 8000 | FastAPI: ingestion pipeline + RAG answering. See `ai-service/CLAUDE.md` |

Both app containers read `.env` (gitignored) through `env_file`. `.env.example` lists every variable.

## Local run
```bash
docker compose up -d --build      # the `migrate` service applies infra/postgres/migrations/*.sql first
docker exec -it warranty-backend node dist/cli/set-password.js admin@demo.com admin   # set a login (prompts)
```
Migrations must stay idempotent: they re-run on every `up`. Internal ports (5432, 6333, 5001, 8000) bind to 127.0.0.1. There are no hard-coded logins; use `set-password` to create or reset users.

## End-to-end flow
1. `POST /documents/upload` (fields: `warrantyKind` regular|extended, `assetType`, `vehicleId`, `make`/`model`/`year`, `vin`, `purchaseDate`) → S3 `private-session/{id}/original.pdf` → ai-service `/internal/parse/{id}`: Act 1 (Docling parse → tree → classify → `awaiting_certification`) then Act 2 straight away (schema extraction → chunks → embeddings → Qdrant → `processing_complete`). The uploader can use it from then on.
2. Human review (Regular only; Extended warranties are never reviewed and staff can't see someone else's): `/review/*`. Admin certify moves S3 to `certified/{country}/{make}/{model}/{year}/{id}/` and relabels the Qdrant repository; it only triggers Act 2 if the document was never indexed.
3. Chat `/query/sessions/:id/messages` → ai-service `/query/answer`. Defects `/defects` → `/defect/answer` (once per warranty checked). Retrieval by `documentId` reads any live repository (pending_review, reviewer_approved, certified): the backend decides who may name which document. Retrieval without a document id only sees `repository=certified`.

## Do not
- Set `SQS_QUEUE_URL` locally (see the workspace CLAUDE.md).
- Add `*.pem` files anywhere in this repo.
