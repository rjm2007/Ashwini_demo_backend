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
1. `POST /documents/upload` → S3 `private-session/{id}/original.pdf` → ai-service `/internal/parse/{id}` (Act 1: Docling parse → tree → classify → `awaiting_certification`).
2. Human review: `/review/*`. Admin approve moves S3 to `certified/{country}/{make}/{model}/{year}/{id}/`, sets Qdrant repository, then calls `/internal/process/{id}` (Act 2: schema extraction → chunks → embeddings → Qdrant → `processing_complete`).
3. Chat `/query/sessions/:id/messages` → ai-service `/query/answer`. Defects `/defects` → `/defect/answer`. Retrieval only ever sees `repository=certified` chunks.

## Do not
- Set `SQS_QUEUE_URL` locally (see the workspace CLAUDE.md).
- Add `*.pem` files anywhere in this repo.
