-- TForge migration 016: units of measure and warehouses can be deactivated, like the other masters.
BEGIN;
ALTER TABLE uom       ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;
ALTER TABLE warehouse ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;
COMMIT;
