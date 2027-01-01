-- BOM costing: raw material rate and inward freight per line; percentages per BOM version.
-- Defaults are the percentages of the HLW80A costing sheet.
BEGIN;

ALTER TABLE bom_component
  ADD COLUMN rmc_rate      numeric(14,4) NOT NULL DEFAULT 0 CHECK (rmc_rate >= 0),
  ADD COLUMN freight_amount numeric(14,4) NOT NULL DEFAULT 0 CHECK (freight_amount >= 0);

ALTER TABLE bom_version
  ADD COLUMN inventory_pct numeric(7,4) NOT NULL DEFAULT 1.25 CHECK (inventory_pct >= 0 AND inventory_pct < 100),
  ADD COLUMN wastage_pct   numeric(7,4) NOT NULL DEFAULT 1 CHECK (wastage_pct >= 0 AND wastage_pct < 100),
  ADD COLUMN overhead_pct  numeric(7,4) NOT NULL DEFAULT 1 CHECK (overhead_pct >= 0 AND overhead_pct < 100),
  ADD COLUMN transport_pct numeric(7,4) NOT NULL DEFAULT 1 CHECK (transport_pct >= 0 AND transport_pct < 100),
  ADD COLUMN profit_pct    numeric(7,4) NOT NULL DEFAULT 3 CHECK (profit_pct >= 0 AND profit_pct < 100);

COMMIT;
