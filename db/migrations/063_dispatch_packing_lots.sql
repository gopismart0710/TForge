-- Point 12: packing (boxes, crates, control), freight and lot numbers on the delivery challan and sales invoice.
-- Freight is recorded as its own amount. It is not in the GST taxable value until the accountant confirms the treatment.
ALTER TABLE delivery_challan ADD COLUMN packages_count integer CHECK (packages_count IS NULL OR packages_count >= 0);
ALTER TABLE delivery_challan ADD COLUMN package_type text CHECK (package_type IN ('BOX', 'CRATE', 'CONTROL', 'OTHER'));
ALTER TABLE delivery_challan ADD COLUMN freight_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (freight_amount >= 0);
ALTER TABLE delivery_challan_line ADD COLUMN lot_no text;
ALTER TABLE sales_invoice ADD COLUMN packages_count integer CHECK (packages_count IS NULL OR packages_count >= 0);
ALTER TABLE sales_invoice ADD COLUMN package_type text CHECK (package_type IN ('BOX', 'CRATE', 'CONTROL', 'OTHER'));
ALTER TABLE sales_invoice ADD COLUMN freight_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (freight_amount >= 0);
