-- TForge migration 006: stock valuation and purchase rejects
-- Decision D1: inspection values goods on the received quantity. Rejected goods keep their value
-- in the REJECTED store until they are returned (or scrapped/reworked, later). Returns reverse value.
-- Costing here is weighted average (see notes). Every balance value must equal its ledger total.

BEGIN;

ALTER TABLE stock_balance ADD COLUMN value_amount numeric(18,2) NOT NULL DEFAULT 0;
ALTER TABLE stock_ledger  ADD COLUMN value_amount numeric(18,2) NOT NULL DEFAULT 0 CHECK (value_amount >= 0);

-- Replace the posting function: same checks as before, plus value tracking.
-- p_value (optional) lets a transfer carry the exact value of the goods it moves, so both sides agree to the paisa.
DROP FUNCTION post_stock_movement(uuid,uuid,uuid,uuid,text,numeric,text,uuid,uuid,uuid,numeric,uuid,boolean);

CREATE FUNCTION post_stock_movement(
    p_company        uuid,
    p_plant          uuid,
    p_warehouse      uuid,
    p_item           uuid,
    p_movement_type  text,
    p_qty            numeric,
    p_source_doc_type text,
    p_source_doc_id  uuid,
    p_source_line_id uuid,
    p_posting_key    uuid,
    p_unit_cost      numeric DEFAULT NULL,
    p_posted_by      uuid DEFAULT NULL,
    p_allow_negative boolean DEFAULT false,
    p_value          numeric DEFAULT NULL
) RETURNS bigint AS $$
DECLARE
    v_in_types  text[] := ARRAY['RECEIPT_RM','RECEIPT_RETURN_IN','RECEIPT_FG','RECEIPT_REJECT',
                                'RECEIPT_SCRAP','RECEIPT_VENDOR','TRANSFER_IN','ADJ_IN'];
    v_out_types text[] := ARRAY['ISSUE_PROD','CONSUME_PROD','ISSUE_DISPATCH','ISSUE_VENDOR',
                                'RETURN_PURCHASE','TRANSFER_OUT','ADJ_OUT'];
    v_on_hand   numeric;
    v_reserved  numeric;
    v_value     numeric;
    v_move      numeric;
    v_is_in     boolean;
    v_ledger_id bigint;
BEGIN
    IF p_qty IS NULL OR p_qty <= 0 THEN
        RAISE EXCEPTION 'movement quantity must be positive, got %', p_qty;
    END IF;

    IF p_movement_type = ANY (v_in_types) THEN
        v_is_in := true;
    ELSIF p_movement_type = ANY (v_out_types) THEN
        v_is_in := false;
    ELSE
        RAISE EXCEPTION 'movement type % is not supported by post_stock_movement', p_movement_type;
    END IF;

    INSERT INTO stock_balance (company_id, plant_id, warehouse_id, item_id, on_hand_qty, reserved_qty, value_amount)
    VALUES (p_company, p_plant, p_warehouse, p_item, 0, 0, 0)
    ON CONFLICT (warehouse_id, item_id) DO NOTHING;

    SELECT on_hand_qty, reserved_qty, value_amount INTO v_on_hand, v_reserved, v_value
      FROM stock_balance
     WHERE warehouse_id = p_warehouse AND item_id = p_item
     FOR UPDATE;

    IF NOT v_is_in AND NOT p_allow_negative AND (v_on_hand - v_reserved) < p_qty THEN
        RAISE EXCEPTION 'R2_STOCK_SHORT: available %, requested % (item %, warehouse %)',
            (v_on_hand - v_reserved), p_qty, p_item, p_warehouse
            USING ERRCODE = 'check_violation';
    END IF;

    IF v_is_in THEN
        IF p_value IS NOT NULL THEN
            v_move := p_value;
        ELSIF p_unit_cost IS NOT NULL THEN
            v_move := round(p_qty * p_unit_cost, 2);
        ELSE
            v_move := 0;
        END IF;
    ELSE
        -- Issues leave at the weighted average. Issuing the whole balance clears the value exactly.
        IF v_on_hand <= 0 THEN
            v_move := 0;
        ELSIF p_qty = v_on_hand THEN
            v_move := v_value;
        ELSE
            v_move := round(p_qty * v_value / v_on_hand, 2);
        END IF;
    END IF;

    INSERT INTO stock_ledger (
        company_id, plant_id, warehouse_id, item_id, movement_type,
        qty_in, qty_out, unit_cost, value_amount, source_doc_type, source_doc_id, source_line_id,
        posting_key, posted_by
    ) VALUES (
        p_company, p_plant, p_warehouse, p_item, p_movement_type,
        CASE WHEN v_is_in THEN p_qty ELSE 0 END,
        CASE WHEN v_is_in THEN 0 ELSE p_qty END,
        round(v_move / p_qty, 4), v_move, p_source_doc_type, p_source_doc_id, p_source_line_id,
        p_posting_key, p_posted_by
    ) RETURNING ledger_id INTO v_ledger_id;

    UPDATE stock_balance
       SET on_hand_qty  = on_hand_qty + CASE WHEN v_is_in THEN p_qty ELSE -p_qty END,
           value_amount = value_amount + CASE WHEN v_is_in THEN v_move ELSE -v_move END
     WHERE warehouse_id = p_warehouse AND item_id = p_item;

    RETURN v_ledger_id;
END;
$$ LANGUAGE plpgsql;

-- ------------------------------------------------------------
-- Inspection rejects (decision D1)
-- Moves the rejected quantity from the raw store to the rejected store, at the same value.
-- Accepted goods stay where they are. Total value is unchanged by inspection.
-- Repeat calls for the same inspection are refused by the posting key (R4).
-- ------------------------------------------------------------
CREATE FUNCTION post_inspection_rejects(p_inspection uuid, p_raw uuid, p_reject uuid, p_user uuid)
RETURNS numeric AS $$
DECLARE
    r     record;
    v_out bigint;
    v_val numeric;
BEGIN
    SELECT company_id, plant_id, item_id, rejected_qty INTO r
      FROM inspection WHERE inspection_id = p_inspection;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'inspection % not found', p_inspection;
    END IF;
    IF r.rejected_qty = 0 THEN
        RETURN 0;
    END IF;

    v_out := post_stock_movement(r.company_id, r.plant_id, p_raw, r.item_id, 'TRANSFER_OUT',
        r.rejected_qty, 'INSPECTION', p_inspection, NULL,
        md5('INSP-REJ-OUT:' || p_inspection::text)::uuid, NULL, p_user, false, NULL);

    SELECT value_amount INTO v_val FROM stock_ledger WHERE ledger_id = v_out;

    PERFORM post_stock_movement(r.company_id, r.plant_id, p_reject, r.item_id, 'RECEIPT_REJECT',
        r.rejected_qty, 'INSPECTION', p_inspection, NULL,
        md5('INSP-REJ-IN:' || p_inspection::text)::uuid, NULL, p_user, false, v_val);

    RETURN v_val;
END;
$$ LANGUAGE plpgsql;

-- ------------------------------------------------------------
-- Purchase return of rejected goods
-- Issues from the rejected store at its current value. The return document records the value
-- that was actually removed, taken from the ledger, so the supplier return and stock always agree.
-- ------------------------------------------------------------
CREATE TABLE purchase_return (
    purchase_return_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id         uuid NOT NULL REFERENCES company(company_id),
    plant_id           uuid NOT NULL REFERENCES plant(plant_id),
    supplier_id        uuid NOT NULL REFERENCES supplier(supplier_id),
    warehouse_id       uuid NOT NULL REFERENCES warehouse(warehouse_id),
    item_id            uuid NOT NULL REFERENCES item(item_id),
    qty                numeric(18,3) NOT NULL CHECK (qty > 0),
    unit_cost          numeric(18,4) NOT NULL DEFAULT 0,
    value_amount       numeric(18,2) NOT NULL DEFAULT 0 CHECK (value_amount >= 0),
    returned_at        timestamptz NOT NULL DEFAULT now(),
    posted_by          uuid REFERENCES app_user(user_id)
);

CREATE TRIGGER audit_purchase_return AFTER INSERT OR UPDATE OR DELETE ON purchase_return
    FOR EACH ROW EXECUTE FUNCTION audit_row('purchase_return_id');

CREATE FUNCTION post_purchase_return(p_company uuid, p_plant uuid, p_supplier uuid, p_warehouse uuid,
                                     p_item uuid, p_qty numeric, p_user uuid)
RETURNS uuid AS $$
DECLARE
    v_id     uuid;
    v_ledger bigint;
    v_val    numeric;
    v_unit   numeric;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM supplier WHERE supplier_id = p_supplier AND company_id = p_company) THEN
        RAISE EXCEPTION 'supplier % does not belong to company %', p_supplier, p_company
            USING ERRCODE = 'foreign_key_violation';
    END IF;

    INSERT INTO purchase_return (company_id, plant_id, supplier_id, warehouse_id, item_id, qty, posted_by)
    VALUES (p_company, p_plant, p_supplier, p_warehouse, p_item, p_qty, p_user)
    RETURNING purchase_return_id INTO v_id;

    v_ledger := post_stock_movement(p_company, p_plant, p_warehouse, p_item, 'RETURN_PURCHASE',
        p_qty, 'PURCHASE_RETURN', v_id, NULL, gen_random_uuid(), NULL, p_user, false, NULL);

    SELECT value_amount, unit_cost INTO v_val, v_unit FROM stock_ledger WHERE ledger_id = v_ledger;
    UPDATE purchase_return SET value_amount = v_val, unit_cost = v_unit WHERE purchase_return_id = v_id;

    RETURN v_id;
END;
$$ LANGUAGE plpgsql;

-- ------------------------------------------------------------
-- Value reconciliation (C7 for value): any balance whose value differs from its ledger total.
-- An empty result means every balance agrees with its history.
-- ------------------------------------------------------------
CREATE FUNCTION reconcile_value(p_company uuid)
RETURNS TABLE (out_warehouse uuid, out_item uuid, balance_value numeric, ledger_value numeric) AS $$
    SELECT b.warehouse_id, b.item_id, b.value_amount, COALESCE(s.v, 0)
      FROM stock_balance b
      LEFT JOIN (
          SELECT warehouse_id, item_id,
                 SUM(CASE WHEN qty_in > 0 THEN value_amount ELSE -value_amount END) AS v
            FROM stock_ledger GROUP BY warehouse_id, item_id
      ) s ON s.warehouse_id = b.warehouse_id AND s.item_id = b.item_id
     WHERE b.company_id = p_company
       AND b.value_amount <> COALESCE(s.v, 0);
$$ LANGUAGE sql;

COMMIT;
