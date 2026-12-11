-- TForge migration 008: FIFO and weighted-average costing (configured per company)
-- FIFO: each receipt is a stock layer; issues consume the oldest layers first and carry their value.
-- Weighted average: issues leave at the running average value of the balance.
-- The method cannot change once the company has stock movements.

BEGIN;

CREATE TABLE stock_layer (
    layer_id        bigserial PRIMARY KEY,
    company_id      uuid NOT NULL REFERENCES company(company_id),
    warehouse_id    uuid NOT NULL REFERENCES warehouse(warehouse_id),
    item_id         uuid NOT NULL REFERENCES item(item_id),
    ledger_id       bigint NOT NULL UNIQUE REFERENCES stock_ledger(ledger_id),
    remaining_qty   numeric(18,3) NOT NULL CHECK (remaining_qty >= 0),
    remaining_value numeric(18,2) NOT NULL CHECK (remaining_value >= 0),
    CHECK (remaining_qty > 0 OR remaining_value = 0)
);
CREATE INDEX stock_layer_fifo ON stock_layer (warehouse_id, item_id, ledger_id) WHERE remaining_qty > 0;

-- Layers change only through post_stock_movement; reconcile_layers detects any direct change.

-- Method cannot change once stock has moved for the company.
CREATE FUNCTION guard_valuation_method() RETURNS trigger AS $$
BEGIN
    IF NEW.valuation_method IS DISTINCT FROM OLD.valuation_method
       AND EXISTS (SELECT 1 FROM stock_ledger WHERE company_id = OLD.company_id) THEN
        RAISE EXCEPTION 'COSTING_LOCKED: valuation method cannot change after stock movements have been posted'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER company_valuation_guard BEFORE UPDATE OF valuation_method ON company
    FOR EACH ROW EXECUTE FUNCTION guard_valuation_method();

-- Posting function with costing by company method. Same arguments as migration 006.
DROP FUNCTION post_stock_movement(uuid,uuid,uuid,uuid,text,numeric,text,uuid,uuid,uuid,numeric,uuid,boolean,numeric);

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
    v_method    text;
    v_on_hand   numeric;
    v_reserved  numeric;
    v_value     numeric;
    v_move      numeric;
    v_is_in     boolean;
    v_ledger_id bigint;
    v_left      numeric;
    v_take      numeric;
    v_cost      numeric;
    l           record;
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

    SELECT valuation_method INTO v_method FROM company WHERE company_id = p_company;
    IF v_method IS NULL THEN
        RAISE EXCEPTION 'company % not found', p_company;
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
    ELSIF v_method = 'FIFO' THEN
        -- Consume the oldest layers first. Each layer gives up its value pro rata; a layer that is
        -- used up gives up exactly what remains, so no paise are lost.
        v_left := p_qty;
        v_move := 0;
        FOR l IN
            SELECT layer_id, remaining_qty, remaining_value FROM stock_layer
             WHERE warehouse_id = p_warehouse AND item_id = p_item AND remaining_qty > 0
             ORDER BY ledger_id
             FOR UPDATE
        LOOP
            EXIT WHEN v_left <= 0;
            v_take := LEAST(l.remaining_qty, v_left);
            IF v_take = l.remaining_qty THEN
                v_cost := l.remaining_value;
            ELSE
                v_cost := round(v_take * l.remaining_value / l.remaining_qty, 2);
            END IF;
            UPDATE stock_layer
               SET remaining_qty = remaining_qty - v_take,
                   remaining_value = remaining_value - v_cost
             WHERE layer_id = l.layer_id;
            v_move := v_move + v_cost;
            v_left := v_left - v_take;
        END LOOP;
        -- Any quantity not covered by layers (only possible with an approved negative-stock exception) carries no value.
    ELSE
        -- Weighted average: leave at the running average. Issuing the whole balance clears its value exactly.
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

    IF v_is_in AND v_method = 'FIFO' THEN
        INSERT INTO stock_layer (company_id, warehouse_id, item_id, ledger_id, remaining_qty, remaining_value)
        VALUES (p_company, p_warehouse, p_item, v_ledger_id, p_qty, v_move);
    END IF;

    UPDATE stock_balance
       SET on_hand_qty  = on_hand_qty + CASE WHEN v_is_in THEN p_qty ELSE -p_qty END,
           value_amount = value_amount + CASE WHEN v_is_in THEN v_move ELSE -v_move END
     WHERE warehouse_id = p_warehouse AND item_id = p_item;

    RETURN v_ledger_id;
END;
$$ LANGUAGE plpgsql;

-- Layer reconciliation (C7 for FIFO): layers must add up to the balance, qty and value.
CREATE FUNCTION reconcile_layers(p_company uuid)
RETURNS TABLE (out_warehouse uuid, out_item uuid, balance_qty numeric, layer_qty numeric,
               balance_value numeric, layer_value numeric) AS $$
    SELECT b.warehouse_id, b.item_id, b.on_hand_qty, COALESCE(s.q, 0), b.value_amount, COALESCE(s.v, 0)
      FROM stock_balance b
      LEFT JOIN (
          SELECT warehouse_id, item_id, SUM(remaining_qty) AS q, SUM(remaining_value) AS v
            FROM stock_layer GROUP BY warehouse_id, item_id
      ) s ON s.warehouse_id = b.warehouse_id AND s.item_id = b.item_id
     WHERE b.company_id = p_company
       AND (b.on_hand_qty <> COALESCE(s.q, 0) OR b.value_amount <> COALESCE(s.v, 0));
$$ LANGUAGE sql;

COMMIT;
