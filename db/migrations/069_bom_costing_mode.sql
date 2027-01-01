-- BOM costing: each of the five costing items is either a percentage or a fixed amount (Rs).
-- Existing rows keep their percentages.
BEGIN;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT conname FROM pg_constraint
            WHERE conrelid = 'bom_version'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ILIKE '%_pct%'
  LOOP
    EXECUTE format('ALTER TABLE bom_version DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;

ALTER TABLE bom_version
  ALTER COLUMN inventory_pct TYPE numeric(14,4),
  ALTER COLUMN wastage_pct TYPE numeric(14,4),
  ALTER COLUMN overhead_pct TYPE numeric(14,4),
  ALTER COLUMN transport_pct TYPE numeric(14,4),
  ALTER COLUMN profit_pct TYPE numeric(14,4),
  ADD CONSTRAINT bom_version_costing_nonneg CHECK (inventory_pct >= 0 AND wastage_pct >= 0 AND overhead_pct >= 0 AND transport_pct >= 0 AND profit_pct >= 0),
  ADD COLUMN inventory_mode text NOT NULL DEFAULT 'PCT' CHECK (inventory_mode IN ('PCT','AMT')),
  ADD COLUMN wastage_mode   text NOT NULL DEFAULT 'PCT' CHECK (wastage_mode IN ('PCT','AMT')),
  ADD COLUMN overhead_mode  text NOT NULL DEFAULT 'PCT' CHECK (overhead_mode IN ('PCT','AMT')),
  ADD COLUMN transport_mode text NOT NULL DEFAULT 'PCT' CHECK (transport_mode IN ('PCT','AMT')),
  ADD COLUMN profit_mode    text NOT NULL DEFAULT 'PCT' CHECK (profit_mode IN ('PCT','AMT'));

COMMIT;
