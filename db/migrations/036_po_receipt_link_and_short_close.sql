-- 036: goods receipts can be made against an approved purchase order (Stage 2 exit),
-- and sales orders can be short-closed with a recorded reason (Stage 2B).

ALTER TABLE goods_receipt
    ADD COLUMN purchase_order_id uuid REFERENCES purchase_order(purchase_order_id);
ALTER TABLE goods_receipt_line
    ADD COLUMN purchase_order_line_id uuid REFERENCES purchase_order_line(purchase_order_line_id);

CREATE INDEX goods_receipt_po_idx ON goods_receipt (purchase_order_id) WHERE purchase_order_id IS NOT NULL;
CREATE INDEX goods_receipt_line_po_idx ON goods_receipt_line (purchase_order_line_id) WHERE purchase_order_line_id IS NOT NULL;

ALTER TABLE sales_order
    ADD COLUMN short_close_reason text,
    ADD COLUMN short_closed_by uuid REFERENCES app_user(user_id),
    ADD COLUMN short_closed_at timestamptz;
