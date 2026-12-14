-- 031: reversing a goods receipt (option 2). Under FIFO each receipt has its own stock layer, which
-- holds the receipt's original value. A reversal removes that layer at that value, so no adjustment is
-- needed. A receipt whose goods have been issued cannot be reversed; use a purchase return for those.
BEGIN;

INSERT INTO permission (code, module, action) VALUES ('GOODS_RECEIPT.REVERSE', 'PURCHASE', 'REVERSE')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id)
SELECT r.role_id, p.permission_id FROM role r JOIN permission p ON TRUE
 WHERE r.code = 'ADMIN' AND p.code = 'GOODS_RECEIPT.REVERSE'
ON CONFLICT DO NOTHING;

CREATE TABLE goods_receipt_reversal (
    reversal_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id       uuid NOT NULL REFERENCES company(company_id),
    goods_receipt_id uuid NOT NULL UNIQUE REFERENCES goods_receipt(goods_receipt_id),
    doc_number       text NOT NULL,
    doc_date         date NOT NULL,
    total_value      numeric(18,2) NOT NULL CHECK (total_value >= 0),
    posted_by        uuid REFERENCES app_user(user_id),
    posted_at        timestamptz NOT NULL DEFAULT now(),
    UNIQUE (company_id, doc_number)
);

CREATE TABLE goods_receipt_reversal_line (
    reversal_line_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    reversal_id           uuid NOT NULL REFERENCES goods_receipt_reversal(reversal_id),
    goods_receipt_line_id uuid NOT NULL REFERENCES goods_receipt_line(goods_receipt_line_id),
    ledger_id             bigint NOT NULL REFERENCES stock_ledger(ledger_id),
    qty                   numeric(18,3) NOT NULL CHECK (qty > 0),
    line_value            numeric(18,2) NOT NULL CHECK (line_value >= 0),
    UNIQUE (goods_receipt_line_id)
);

CREATE TRIGGER audit_goods_receipt_reversal AFTER INSERT ON goods_receipt_reversal
    FOR EACH ROW EXECUTE FUNCTION audit_row('reversal_id');
CREATE TRIGGER goods_receipt_reversal_no_change BEFORE UPDATE OR DELETE ON goods_receipt_reversal
    FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER goods_receipt_reversal_line_no_change BEFORE UPDATE OR DELETE ON goods_receipt_reversal_line
    FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Removes one unissued receipt layer at its original value. Refuses when any of the goods has been issued.
CREATE FUNCTION post_layer_reversal(p_company uuid, p_plant uuid, p_warehouse uuid, p_item uuid, p_qty numeric,
                                    p_layer_ledger bigint, p_source_doc_id uuid, p_source_line_id uuid,
                                    p_posting_key uuid, p_user uuid)
RETURNS bigint AS $$
DECLARE
    v_method text;
    v_layer  record;
    v_ledger bigint;
BEGIN
    SELECT valuation_method INTO v_method FROM company WHERE company_id = p_company;
    IF v_method IS DISTINCT FROM 'FIFO' THEN
        RAISE EXCEPTION 'REVERSAL_NEEDS_FIFO: this company values stock by %, and receipt reversal is built for FIFO', v_method;
    END IF;

    PERFORM 1 FROM stock_balance WHERE warehouse_id = p_warehouse AND item_id = p_item FOR UPDATE;

    SELECT layer_id, remaining_qty, remaining_value INTO v_layer
      FROM stock_layer
     WHERE ledger_id = p_layer_ledger AND warehouse_id = p_warehouse AND item_id = p_item
       FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'REVERSAL_NO_LAYER: the receipt layer was not found';
    END IF;
    IF v_layer.remaining_qty <> p_qty THEN
        RAISE EXCEPTION 'REVERSAL_ISSUED: % of % received has already been issued; use a purchase return for the goods sent back',
            p_qty - v_layer.remaining_qty, p_qty USING ERRCODE = 'check_violation';
    END IF;

    INSERT INTO stock_ledger (
        company_id, plant_id, warehouse_id, item_id, movement_type,
        qty_in, qty_out, unit_cost, value_amount, source_doc_type, source_doc_id, source_line_id,
        posting_key, posted_by
    ) VALUES (
        p_company, p_plant, p_warehouse, p_item, 'ADJ_OUT',
        0, p_qty, round(v_layer.remaining_value / p_qty, 4), v_layer.remaining_value,
        'GOODS_RECEIPT_REVERSAL', p_source_doc_id, p_source_line_id, p_posting_key, p_user
    ) RETURNING ledger_id INTO v_ledger;

    UPDATE stock_layer SET remaining_qty = 0, remaining_value = 0 WHERE layer_id = v_layer.layer_id;
    UPDATE stock_balance
       SET on_hand_qty  = on_hand_qty - p_qty,
           value_amount = value_amount - v_layer.remaining_value
     WHERE warehouse_id = p_warehouse AND item_id = p_item;

    RETURN v_ledger;
END;
$$ LANGUAGE plpgsql;

COMMIT;
