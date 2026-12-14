-- 033: every new purchase return names the goods receipt it comes from (older returns stay blank).
BEGIN;

ALTER TABLE purchase_return
    ADD COLUMN goods_receipt_id uuid REFERENCES goods_receipt(goods_receipt_id);

CREATE INDEX purchase_return_receipt_idx ON purchase_return (goods_receipt_id);

COMMIT;
