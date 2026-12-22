-- 014_regular_extended_vehicles.sql
-- Client meeting 2026-12-22:
-- 1. Two kinds of warranty. 'regular' = the maker's warranty, same for every
--    vehicle of a make+model+year, shared with every driver once certified.
--    'extended' = bought for ONE vehicle (VIN), always private to its uploader.
--    (documents.warranty_type keeps its old meaning: standard / non_standard.)
-- 2. Asset type (truck / trailer), the VIN and purchase date the uploader typed.
-- 3. vehicles: a driver's saved vehicles ("My Vehicles").
-- 4. warranty_pins: a driver's pinned library warranties.
-- 5. defects.vehicle_id: a defect filed against a saved vehicle.
-- Idempotent: safe to re-run (like every migration in this folder).
\set ON_ERROR_STOP on

CREATE TABLE IF NOT EXISTS vehicles (
  id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  user_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  nickname       VARCHAR(100),
  asset_type     TEXT NOT NULL DEFAULT 'truck',
  make           VARCHAR(255) NOT NULL,
  model          VARCHAR(255) NOT NULL,
  year           INTEGER,
  vin            VARCHAR(64),
  purchase_date  DATE,
  current_mileage INTEGER,
  created_at     TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_vehicles_user ON vehicles (user_id);
-- One saved vehicle per VIN per driver.
CREATE UNIQUE INDEX IF NOT EXISTS uq_vehicles_user_vin ON vehicles (user_id, UPPER(vin)) WHERE vin IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'vehicles_asset_type_check') THEN
    ALTER TABLE vehicles ADD CONSTRAINT vehicles_asset_type_check CHECK (asset_type IN ('truck', 'trailer'));
  END IF;
END $$;

ALTER TABLE documents ADD COLUMN IF NOT EXISTS warranty_kind TEXT NOT NULL DEFAULT 'regular';
ALTER TABLE documents ADD COLUMN IF NOT EXISTS asset_type TEXT;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS owner_vin VARCHAR(64);
ALTER TABLE documents ADD COLUMN IF NOT EXISTS owner_purchase_date DATE;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS vehicle_id UUID REFERENCES vehicles(id) ON DELETE SET NULL;
-- TRUE once the uploader answered "is this Extended?" (or chose the kind knowingly).
ALTER TABLE documents ADD COLUMN IF NOT EXISTS kind_confirmed BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'documents_warranty_kind_check') THEN
    ALTER TABLE documents ADD CONSTRAINT documents_warranty_kind_check CHECK (warranty_kind IN ('regular', 'extended'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'documents_asset_type_check') THEN
    ALTER TABLE documents ADD CONSTRAINT documents_asset_type_check CHECK (asset_type IS NULL OR asset_type IN ('truck', 'trailer'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_documents_kind_repo ON documents (warranty_kind, current_repository);
CREATE INDEX IF NOT EXISTS idx_documents_uploaded_by ON documents (uploaded_by);

CREATE TABLE IF NOT EXISTS warranty_pins (
  user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id UUID NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  created_at  TIMESTAMP NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, document_id)
);

ALTER TABLE defects ADD COLUMN IF NOT EXISTS vehicle_id UUID REFERENCES vehicles(id) ON DELETE SET NULL;
