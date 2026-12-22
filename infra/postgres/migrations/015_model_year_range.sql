-- 015: one Regular warranty can cover several model years ("2019-2023 model years").
-- documents.year is the first model year, documents.year_to the last (NULL = only `year`).
ALTER TABLE documents ADD COLUMN IF NOT EXISTS year_to INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'documents_year_to_check') THEN
    ALTER TABLE documents ADD CONSTRAINT documents_year_to_check
      CHECK (year_to IS NULL OR (year IS NOT NULL AND year_to > year AND year_to - year <= 30));
  END IF;
END $$;
