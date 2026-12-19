-- Point 11: each purchase inward line goes to the store of its material category (FG, semi-FG, raw).
-- Existing lines keep no warehouse here; reversals fall back to the receipt's own warehouse for them.
-- goods_receipt_line is append-only, so nothing is back-filled.
ALTER TABLE goods_receipt_line ADD COLUMN IF NOT EXISTS warehouse_id uuid REFERENCES warehouse(warehouse_id);
