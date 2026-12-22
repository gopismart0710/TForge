-- Freight and packing on a dispatch come from SERVICE items in the item master, at that item's current standard rate.
ALTER TABLE item ADD COLUMN standard_rate numeric(14,2);
ALTER TABLE delivery_challan ADD COLUMN freight_item_id uuid REFERENCES item(item_id);
ALTER TABLE delivery_challan ADD COLUMN packing_item_id uuid REFERENCES item(item_id);
ALTER TABLE delivery_challan ADD COLUMN packing_amount numeric(14,2) NOT NULL DEFAULT 0;
ALTER TABLE sales_invoice ADD COLUMN packing_amount numeric(14,2) NOT NULL DEFAULT 0;
