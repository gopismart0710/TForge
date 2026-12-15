-- Stage 5 part 3: stock that arrives while the balance is negative settles the negative quantity first.
-- Settled units are covered at the average cost the shortfall was issued at; the difference to purchase cost is a variance.
BEGIN;

-- Shortfall layers may now be fully settled (zero quantity and value).
ALTER TABLE stock_layer DROP CONSTRAINT stock_layer_shape;
ALTER TABLE stock_layer ADD CONSTRAINT stock_layer_shape CHECK (
    (NOT is_shortfall AND remaining_qty >= 0 AND remaining_value >= 0 AND (remaining_qty > 0 OR remaining_value = 0))
    OR
    (is_shortfall AND remaining_qty <= 0 AND remaining_value <= 0 AND (remaining_qty < 0 OR remaining_value = 0))
);

CREATE TABLE stock_cost_variance (
    variance_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id       uuid NOT NULL REFERENCES company(company_id),
    plant_id         uuid NOT NULL REFERENCES plant(plant_id),
    warehouse_id     uuid NOT NULL REFERENCES warehouse(warehouse_id),
    item_id          uuid NOT NULL REFERENCES item(item_id),
    receipt_ledger_id bigint NOT NULL REFERENCES stock_ledger(ledger_id),
    settled_qty      numeric(18,3) NOT NULL CHECK (settled_qty > 0),
    cover_value      numeric(18,2) NOT NULL,
    purchase_value   numeric(18,2) NOT NULL,
    variance_amount  numeric(18,2) NOT NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    CHECK (variance_amount = purchase_value - cover_value)
);
CREATE INDEX stock_cost_variance_item_idx ON stock_cost_variance (company_id, item_id);
CREATE TRIGGER audit_stock_cost_variance AFTER INSERT OR UPDATE OR DELETE ON stock_cost_variance
    FOR EACH ROW EXECUTE FUNCTION audit_row('variance_id');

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
    p_allow_negative boolean DEFAULT false,
    p_value          numeric DEFAULT NULL
) RETURNS bigint AS $$
DECLARE
    v_in_types  text[] := ARRAY['RECEIPT_RM','RECEIPT_RETURN_IN','RECEIPT_FG','RECEIPT_REJECT',
                                'RECEIPT_SCRAP','RECEIPT_VENDOR','TRANSFER_IN','ADJ_IN'];
    v_out_types text[] := ARRAY['ISSUE_PROD','CONSUME_PROD','ISSUE_DISPATCH','ISSUE_VENDOR',
                                'RETURN_PURCHASE','TRANSFER_OUT','ADJ_OUT'];
    v_method     text;
    v_on_hand    numeric;
    v_reserved   numeric;
    v_value      numeric;
    v_move       numeric;
    v_is_in      boolean;
    v_ledger_id  bigint;
    v_left       numeric;
    v_take       numeric;
    v_cost       numeric;
    v_avail      numeric := 0;
    v_short      numeric := 0;
    v_short_value numeric := 0;
    v_avg        numeric;
    v_last_cost  numeric;
    v_exc        uuid;
    v_nqty       numeric;
    v_nval       numeric;
    v_s          numeric;
    v_sp         numeric;
    v_ns         numeric;
    v_var        numeric;
    l            record;
BEGIN
    IF p_qty IS NULL OR p_qty <= 0 THEN
        RAISE EXCEPTION 'movement quantity must be positive, got %', p_qty;
    END IF;
    IF p_allow_negative THEN
        RAISE EXCEPTION 'NEGATIVE_NOT_ALLOWED: negative stock needs a request approved by an admin';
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

    IF NOT v_is_in THEN
        v_avail := LEAST(p_qty, GREATEST(v_on_hand - v_reserved, 0));
        v_short := p_qty - v_avail;
    END IF;

    IF v_short > 0 THEN
        -- The part not covered by stock needs an approved exception for this exact document, warehouse, item and quantity.
        SELECT exception_id INTO v_exc FROM stock_negative_exception
         WHERE company_id = p_company AND warehouse_id = p_warehouse AND item_id = p_item
           AND source_doc_type = p_source_doc_type AND source_doc_id IS NOT DISTINCT FROM p_source_doc_id
           AND status = 'APPROVED' AND qty = v_short
         ORDER BY approved_at
         LIMIT 1
         FOR UPDATE SKIP LOCKED;
        IF v_exc IS NULL THEN
            RAISE EXCEPTION 'R2_STOCK_SHORT: available %, requested % (item %, warehouse %)',
                (v_on_hand - v_reserved), p_qty, p_item, p_warehouse
                USING ERRCODE = 'check_violation';
        END IF;
        -- The shortfall is valued at the item's average cost. With no stock left, the last known cost is used.
        IF v_on_hand > 0 THEN
            v_avg := v_value / v_on_hand;
        ELSE
            SELECT unit_cost INTO v_last_cost FROM stock_ledger
             WHERE company_id = p_company AND item_id = p_item AND unit_cost IS NOT NULL AND unit_cost > 0
             ORDER BY ledger_id DESC LIMIT 1;
            IF v_last_cost IS NULL THEN
                RAISE EXCEPTION 'NEGATIVE_NO_COST: no cost is known for this item yet, so the shortfall cannot be valued';
            END IF;
            v_avg := v_last_cost;
        END IF;
        v_short_value := round(v_short * v_avg, 2);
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
        -- Consume the oldest layers first, for the quantity that stock covers. Each layer gives up its value pro rata;
        -- a layer that is used up gives up exactly what remains, so no paise are lost.
        v_left := v_avail;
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
        v_move := v_move + v_short_value;
    ELSE
        -- Weighted average: leave at the running average. Issuing the whole balance clears its value exactly.
        IF v_avail <= 0 THEN
            v_move := 0;
        ELSIF v_avail = v_on_hand THEN
            v_move := v_value;
        ELSE
            v_move := round(v_avail * v_value / v_on_hand, 2);
        END IF;
        v_move := v_move + v_short_value;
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
    ELSIF NOT v_is_in AND v_short > 0 AND v_method = 'FIFO' THEN
        INSERT INTO stock_layer (company_id, warehouse_id, item_id, ledger_id, remaining_qty, remaining_value, is_shortfall)
        VALUES (p_company, p_warehouse, p_item, v_ledger_id, -v_short, -v_short_value, true);
    END IF;

    UPDATE stock_balance
       SET on_hand_qty  = on_hand_qty + CASE WHEN v_is_in THEN p_qty ELSE -p_qty END,
           value_amount = value_amount + CASE WHEN v_is_in THEN v_move ELSE -v_move END
     WHERE warehouse_id = p_warehouse AND item_id = p_item;

    IF v_short > 0 THEN
        UPDATE stock_negative_exception SET status = 'USED', used_ledger_id = v_ledger_id WHERE exception_id = v_exc;
    END IF;

    -- Stage 5 part 3: stock arriving while the balance is negative settles the negative first.
    -- The settled units are covered at the average cost the shortfall was issued at (option 1). The difference
    -- between what they cost at purchase and that cover is recorded as a variance, and leaves stock value.
    IF v_is_in AND v_on_hand < 0 THEN
        v_nqty := -v_on_hand;
        v_nval := -v_value;
        v_s := LEAST(p_qty, v_nqty);
        IF v_s > 0 THEN
            IF v_s = p_qty THEN
                v_sp := v_move;
            ELSE
                v_sp := round(v_move * v_s / p_qty, 2);
            END IF;
            IF v_method = 'FIFO' THEN
                v_ns := 0;
                v_left := v_s;
                FOR l IN
                    SELECT layer_id, remaining_qty, remaining_value FROM stock_layer
                     WHERE warehouse_id = p_warehouse AND item_id = p_item AND is_shortfall AND remaining_qty < 0
                     ORDER BY ledger_id
                     FOR UPDATE
                LOOP
                    EXIT WHEN v_left <= 0;
                    v_take := LEAST(-l.remaining_qty, v_left);
                    IF v_take = -l.remaining_qty THEN
                        v_cost := -l.remaining_value;
                    ELSE
                        v_cost := round(v_take * (-l.remaining_value) / (-l.remaining_qty), 2);
                    END IF;
                    UPDATE stock_layer
                       SET remaining_qty = remaining_qty + v_take,
                           remaining_value = remaining_value + v_cost
                     WHERE layer_id = l.layer_id;
                    v_ns := v_ns + v_cost;
                    v_left := v_left - v_take;
                END LOOP;
                -- The receipt's own layer keeps only the units that were not used to settle.
                UPDATE stock_layer
                   SET remaining_qty = p_qty - v_s, remaining_value = v_move - v_sp
                 WHERE ledger_id = v_ledger_id;
            ELSE
                IF v_s = v_nqty THEN
                    v_ns := v_nval;
                ELSE
                    v_ns := round(v_nval * v_s / v_nqty, 2);
                END IF;
            END IF;
            v_var := v_sp - v_ns;
            UPDATE stock_balance SET value_amount = value_amount - v_var
             WHERE warehouse_id = p_warehouse AND item_id = p_item;
            INSERT INTO stock_cost_variance (company_id, plant_id, warehouse_id, item_id, receipt_ledger_id,
                                             settled_qty, cover_value, purchase_value, variance_amount)
            VALUES (p_company, p_plant, p_warehouse, p_item, v_ledger_id, v_s, v_ns, v_sp, v_var);
        END IF;
    END IF;

    RETURN v_ledger_id;
END;
$$ LANGUAGE plpgsql;

COMMIT;
