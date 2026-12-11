-- TForge migration 002: posting primitives (Stage 1)
-- Adds: document numbering, stock posting (R2, R4, R10, R15), stock reconciliation (C7).
-- All stock changes must go through post_stock_movement(). Nothing else writes stock_balance.

BEGIN;

-- ------------------------------------------------------------
-- Document numbering (rule R5)
-- Allocates the next number under a row lock, so concurrent
-- callers never receive the same number.
-- Format: <prefix>/<fy code>/<4+ digit sequence>
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION next_doc_number(
    p_company uuid, p_plant uuid, p_fy uuid, p_doc_type text, p_default_prefix text DEFAULT NULL
) RETURNS text AS $$
DECLARE
    v_prefix text;
    v_value  bigint;
    v_fy     text;
BEGIN
    SELECT code INTO v_fy FROM financial_year
     WHERE fy_id = p_fy AND company_id = p_company;
    IF v_fy IS NULL THEN
        RAISE EXCEPTION 'financial year % not found for company %', p_fy, p_company;
    END IF;

    -- Create the sequence row on first use, then lock it.
    INSERT INTO document_sequence (company_id, plant_id, fy_id, doc_type, prefix, next_value)
    VALUES (p_company, p_plant, p_fy, p_doc_type, COALESCE(p_default_prefix, p_doc_type), 1)
    ON CONFLICT (company_id, plant_id, fy_id, doc_type) DO NOTHING;

    UPDATE document_sequence
       SET next_value = next_value + 1
     WHERE company_id = p_company AND plant_id = p_plant
       AND fy_id = p_fy AND doc_type = p_doc_type
     RETURNING prefix, next_value - 1 INTO v_prefix, v_value;

    RETURN v_prefix || '/' || v_fy || '/' || lpad(v_value::text, 4, '0');
END;
$$ LANGUAGE plpgsql;

-- ------------------------------------------------------------
-- Stock posting (rules R2, R4, R10, R15)
-- One call = one ledger row + one balance update, in the caller's transaction.
--   * Quantity sign is fixed by movement type (see 03-business-rules, section 4).
--   * Issues are refused when they exceed available stock (on_hand - reserved),
--     unless p_allow_negative is true (approved exception, Q13).
--   * A repeated posting_key raises unique_violation (R4); the caller treats that as "already posted".
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION post_stock_movement(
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
    p_allow_negative boolean DEFAULT false
) RETURNS bigint AS $$
DECLARE
    v_in_types  text[] := ARRAY['RECEIPT_RM','RECEIPT_RETURN_IN','RECEIPT_FG','RECEIPT_REJECT',
                                'RECEIPT_SCRAP','RECEIPT_VENDOR','TRANSFER_IN','ADJ_IN'];
    v_out_types text[] := ARRAY['ISSUE_PROD','CONSUME_PROD','ISSUE_DISPATCH','ISSUE_VENDOR',
                                'RETURN_PURCHASE','TRANSFER_OUT','ADJ_OUT'];
    v_on_hand   numeric;
    v_reserved  numeric;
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

    -- Lock (or create) the balance row for this warehouse and item.
    INSERT INTO stock_balance (company_id, plant_id, warehouse_id, item_id, on_hand_qty, reserved_qty)
    VALUES (p_company, p_plant, p_warehouse, p_item, 0, 0)
    ON CONFLICT (warehouse_id, item_id) DO NOTHING;

    SELECT on_hand_qty, reserved_qty INTO v_on_hand, v_reserved
      FROM stock_balance
     WHERE warehouse_id = p_warehouse AND item_id = p_item
     FOR UPDATE;

    IF NOT v_is_in AND NOT p_allow_negative AND (v_on_hand - v_reserved) < p_qty THEN
        RAISE EXCEPTION 'R2_STOCK_SHORT: available %, requested % (item %, warehouse %)',
            (v_on_hand - v_reserved), p_qty, p_item, p_warehouse
            USING ERRCODE = 'check_violation';
    END IF;

    INSERT INTO stock_ledger (
        company_id, plant_id, warehouse_id, item_id, movement_type,
        qty_in, qty_out, unit_cost, source_doc_type, source_doc_id, source_line_id,
        posting_key, posted_by
    ) VALUES (
        p_company, p_plant, p_warehouse, p_item, p_movement_type,
        CASE WHEN v_is_in THEN p_qty ELSE 0 END,
        CASE WHEN v_is_in THEN 0 ELSE p_qty END,
        p_unit_cost, p_source_doc_type, p_source_doc_id, p_source_line_id,
        p_posting_key, p_posted_by
    ) RETURNING ledger_id INTO v_ledger_id;

    UPDATE stock_balance
       SET on_hand_qty = on_hand_qty + CASE WHEN v_is_in THEN p_qty ELSE -p_qty END
     WHERE warehouse_id = p_warehouse AND item_id = p_item;

    RETURN v_ledger_id;
END;
$$ LANGUAGE plpgsql;

-- ------------------------------------------------------------
-- Reconciliation (rule C7, rule R8 for stock)
-- Returns every balance row that differs from the sum of its ledger rows.
-- An empty result means the books agree. Run nightly; any row is an incident.
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION reconcile_stock(p_company uuid)
RETURNS TABLE (warehouse_id uuid, item_id uuid, balance_qty numeric, ledger_qty numeric, difference numeric)
AS $$
    SELECT b.warehouse_id, b.item_id, b.on_hand_qty,
           COALESCE(l.net, 0) AS ledger_qty,
           b.on_hand_qty - COALESCE(l.net, 0) AS difference
      FROM stock_balance b
      LEFT JOIN (
            SELECT warehouse_id, item_id, SUM(qty_in - qty_out) AS net
              FROM stock_ledger
             WHERE company_id = p_company
             GROUP BY warehouse_id, item_id
      ) l ON l.warehouse_id = b.warehouse_id AND l.item_id = b.item_id
     WHERE b.company_id = p_company
       AND b.on_hand_qty <> COALESCE(l.net, 0);
$$ LANGUAGE sql STABLE;

COMMIT;
