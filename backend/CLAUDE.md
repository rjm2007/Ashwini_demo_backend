# backend (NestJS API, Node 20)

TypeORM against Postgres with `synchronize: false`. Schema changes are new idempotent SQL files in `../infra/postgres/migrations/`; the compose `migrate` service applies them on every `up`.

## Auth
JWT (`JWT_SECRET` of 32+ chars or the API refuses to start, `JWT_EXPIRY`). Passwords are bcrypt only; manage them with `src/cli/set-password.ts`. The global `RolesGuard` (`common/guards/roles.guard.ts`) denies by default, so a route must be `@Public()` or carry `@Roles(...)`. Roles rank admin > reviewer > user.

## Modules (`src/modules/`)
auth, documents (upload → S3 → ai-service parse; Warranty Library, pins, VIN question), vehicles (My Vehicles, `GET /vehicles/:id/warranties`), review (reviewer-approve / admin-approve / reject / archive / restore, S3 moves, Qdrant repository sync, triggers Act 2), query (chat sessions → ai-service `/query/answer`), defects (→ `/defect/answer`), dashboard, cost (proxy to ai-service), app-settings (encrypted API keys), support. Voice calls (Vapi) were removed on 2026-12-20; the `call_logs` and `agent_prompts` tables and the `VAPI_*` env values are kept, unused.

## Conventions
- Calls to the ai-service go through `src/common/ai/ai-service.ts` (`aiFetch`, built-in timeouts).
- Do not load whole tables (especially the large JSON columns on `documents`) for counts. Use SQL aggregation.
- Upload and certify rules: see the business rules in the workspace CLAUDE.md.
