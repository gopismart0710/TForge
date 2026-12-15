-- 041: company switch for the warehouse concept. When off, every active plant gets one default
-- warehouse per kind (codes DEF-RAW, DEF-PRODUCTION ...), so stock still lands in a warehouse record.
BEGIN;

ALTER TABLE company ADD COLUMN IF NOT EXISTS use_warehouses boolean NOT NULL DEFAULT true;

COMMIT;
