-- 013_review_integrity_and_cost_tags.sql
-- 1. documents.archived_from: where an archived ("deleted") document came from.
--    Restore reads this column instead of metadata_json.archive.from, which a
--    metadata edit could previously overwrite.
-- 2. cost_events.defect_id / user_id: lets the ai-service tag defect-answer
--    costs and who caused them, so cost per defect / per user can be computed.
--    No foreign keys on purpose: the ai-service records the cost before the
--    backend saves the defect row (the id is generated up front).
-- Idempotent: safe to re-run (like every migration in this folder).
\set ON_ERROR_STOP on

ALTER TABLE documents ADD COLUMN IF NOT EXISTS archived_from TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'documents_archived_from_check'
  ) THEN
    ALTER TABLE documents
      ADD CONSTRAINT documents_archived_from_check
      CHECK (archived_from IS NULL OR archived_from IN ('pending_review', 'reviewer_approved', 'certified', 'rejected'));
  END IF;
END $$;

-- Backfill from the old JSON location, only for archived rows and only valid values.
UPDATE documents
   SET archived_from = metadata_json->'archive'->>'from'
 WHERE current_repository = 'archived'
   AND archived_from IS NULL
   AND metadata_json->'archive'->>'from' IN ('pending_review', 'reviewer_approved', 'certified', 'rejected');

ALTER TABLE cost_events ADD COLUMN IF NOT EXISTS defect_id UUID;
ALTER TABLE cost_events ADD COLUMN IF NOT EXISTS user_id UUID;
CREATE INDEX IF NOT EXISTS idx_cost_events_defect ON cost_events (defect_id) WHERE defect_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cost_events_user ON cost_events (user_id) WHERE user_id IS NOT NULL;
