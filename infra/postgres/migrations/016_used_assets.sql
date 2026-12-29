-- 016: assets bought used (second-hand). The maker's warranty starts when the asset was first
-- sold new (original in-service date), not when this owner bought it. Idempotent.
ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS bought_used BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS in_service_date DATE;
ALTER TABLE defects  ADD COLUMN IF NOT EXISTS bought_used BOOLEAN;
ALTER TABLE defects  ADD COLUMN IF NOT EXISTS in_service_date DATE;
