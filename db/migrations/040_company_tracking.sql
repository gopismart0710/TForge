-- 040: company-level setting for batch and serial tracking. Items keep their own flags;
-- the company decides which flags are allowed at all.
BEGIN;

ALTER TABLE company ADD COLUMN IF NOT EXISTS tracking_mode text NOT NULL DEFAULT 'NONE'
    CHECK (tracking_mode IN ('NONE','BATCH','SERIAL','BOTH'));

COMMIT;
