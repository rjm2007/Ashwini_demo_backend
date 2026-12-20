-- 011_hardening.sql
-- Duplicate-warranty detection, plus indexes for the analytics page and hot queries.
-- Idempotent: safe to re-run (like every migration in this folder).
\set ON_ERROR_STOP on

-- Exact re-upload detection: SHA-256 of the uploaded PDF bytes.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS file_sha256 TEXT;
CREATE INDEX IF NOT EXISTS idx_documents_file_sha256 ON documents (file_sha256);

-- Set when a document was refused at certification because a certified warranty
-- for the same make + model + year (and same or missing VIN) already exists.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS duplicate_of UUID REFERENCES documents(id);

-- Every blocked duplicate, for the review analytics ("duplicates blocked").
CREATE TABLE IF NOT EXISTS duplicate_events (
  id                    UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  kind                  TEXT NOT NULL CHECK (kind IN ('file_hash', 'vehicle')),
  attempted_filename    TEXT,
  existing_document_id  UUID REFERENCES documents(id) ON DELETE SET NULL,
  user_id               UUID REFERENCES users(id) ON DELETE SET NULL,
  document_id           UUID REFERENCES documents(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_duplicate_events_created ON duplicate_events (created_at);

-- Lookups used by certification duplicate checks, defects and analytics.
CREATE INDEX IF NOT EXISTS idx_documents_repo_status ON documents (current_repository, processing_status);
CREATE INDEX IF NOT EXISTS idx_documents_vehicle ON documents (LOWER(make), year);
CREATE INDEX IF NOT EXISTS idx_cost_events_created ON cost_events (created_at);
CREATE INDEX IF NOT EXISTS idx_query_messages_session_created ON query_messages (session_id, created_at);
