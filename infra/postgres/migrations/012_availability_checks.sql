-- 012_availability_checks.sql
-- One row per "Can't find your vehicle?" lookup (GET /defects/availability).
-- Feeds the analytics "demand gaps" list: vehicles drivers ask for that have
-- no usable warranty yet. make_key / model_key hold the same normalisation as
-- DefectsService.normalize*ForGrouping, so "Volvo VNL 64T" and "volvo vnl64t"
-- group together.
-- Idempotent: safe to re-run (like every migration in this folder).
\set ON_ERROR_STOP on

CREATE TABLE IF NOT EXISTS availability_checks (
  id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  make        VARCHAR(255),
  model       VARCHAR(255),
  year        INTEGER,
  make_key    VARCHAR(255) NOT NULL,
  model_key   VARCHAR(255) NOT NULL DEFAULT '',
  status      VARCHAR(32) NOT NULL,
  user_id     UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at  TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_availability_checks_created ON availability_checks (created_at);
CREATE INDEX IF NOT EXISTS idx_availability_checks_vehicle ON availability_checks (make_key, model_key, year);

-- Analytics lookups added with the reviewer/admin analytics page.
CREATE INDEX IF NOT EXISTS idx_defects_created ON defects (created_at);
CREATE INDEX IF NOT EXISTS idx_reviews_status ON reviews (final_status);
