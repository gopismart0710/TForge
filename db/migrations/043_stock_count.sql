-- 043 (Stage 5B): physical stock count with variance approval.
-- A count records what is physically there. Approval (by a different granted user) posts the
-- difference against the stock on hand at that moment: plus lines add stock at the cost entered,
-- minus lines reduce stock at the current valuation.
BEGIN;

DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT conname FROM pg_constraint
              WHERE conrelid = 'approval_grant'::regclass AND contype = 'c'
                AND pg_get_constraintdef(oid) LIKE '%approval_type%' LOOP
        EXECUTE format('ALTER TABLE approval_grant DROP CONSTRAINT %I', r.conname);
    END LOOP;
END $$;
ALTER TABLE approval_grant ADD CONSTRAINT approval_grant_approval_type_check CHECK (approval_type IN (
    'PURCHASE_ORDER', 'BOM', 'INVOICE', 'INVOICE_RETURN', 'VENDOR_ISSUE', 'CREDIT_OVERRIDE',
    'STOCK_ADJUSTMENT', 'STOCK_TRANSFER', 'STOCK_COUNT'));

CREATE TABLE stock_count (
    count_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id    uuid NOT NULL REFERENCES company(company_id),
    plant_id      uuid NOT NULL REFERENCES plant(plant_id),
    fy_id         uuid NOT NULL REFERENCES financial_year(fy_id),
    warehouse_id  uuid NOT NULL REFERENCES warehouse(warehouse_id),
    doc_number    text NOT NULL,
    doc_date      date NOT NULL,
    status        text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','POSTED')),
    remarks       text,
    created_by    uuid REFERENCES app_user(user_id),
    created_at    timestamptz NOT NULL DEFAULT now(),
    approved_by   uuid REFERENCES app_user(user_id),
    approved_at   timestamptz,
    UNIQUE (company_id, doc_number)
);

CREATE TABLE stock_count_line (
    line_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    count_id      uuid NOT NULL REFERENCES stock_count(count_id) ON DELETE CASCADE,
    company_id    uuid NOT NULL REFERENCES company(company_id),
    line_no       integer NOT NULL,
    item_id       uuid NOT NULL REFERENCES item(item_id),
    system_qty    numeric(18,3) NOT NULL CHECK (system_qty >= 0),   -- on hand when the count was entered
    counted_qty   numeric(18,3) NOT NULL CHECK (counted_qty >= 0),  -- what was physically counted
    unit_cost     numeric(18,4) CHECK (unit_cost IS NULL OR unit_cost >= 0),
    posted_variance numeric(18,3),                                  -- what approval actually posted
    posted_ledger_id bigint,
    UNIQUE (count_id, line_no)
);

CREATE TRIGGER audit_stock_count AFTER INSERT OR UPDATE OR DELETE ON stock_count
    FOR EACH ROW EXECUTE FUNCTION audit_row('count_id');
CREATE TRIGGER audit_stock_count_line AFTER INSERT OR UPDATE OR DELETE ON stock_count_line
    FOR EACH ROW EXECUTE FUNCTION audit_row('line_id');

CREATE OR REPLACE FUNCTION approve_and_post_stock_count(p_count uuid, p_user uuid) RETURNS void AS $$
DECLARE
    h         stock_count%ROWTYPE;
    l         record;
    v_user_co uuid;
    v_on_hand numeric;
    v_var     numeric;
    v_led     bigint;
    v_plant   uuid;
BEGIN
    SELECT * INTO h FROM stock_count WHERE count_id = p_count FOR UPDATE;
    SELECT company_id INTO v_user_co FROM app_user WHERE user_id = p_user;
    IF h.count_id IS NULL OR v_user_co IS DISTINCT FROM h.company_id THEN
        RAISE EXCEPTION 'COUNT_NOT_FOUND: stock count % is not in this company', p_count;
    END IF;
    IF h.status <> 'DRAFT' THEN
        RAISE EXCEPTION 'COUNT_NOT_DRAFT: stock count is %, only a draft can be approved', h.status;
    END IF;
    IF h.created_by IS NOT DISTINCT FROM p_user THEN
        RAISE EXCEPTION 'SAME_USER_APPROVAL: the person who counted cannot approve the count';
    END IF;
    IF NOT approval_granted(p_user, h.company_id, 'STOCK_COUNT') THEN
        RAISE EXCEPTION 'APPROVAL_NOT_GRANTED: this user has no approval grant for STOCK_COUNT';
    END IF;
    SELECT plant_id INTO v_plant FROM warehouse WHERE warehouse_id = h.warehouse_id;
    IF v_plant IS DISTINCT FROM h.plant_id THEN
        RAISE EXCEPTION 'WAREHOUSE_PLANT: the counted store belongs to another plant';
    END IF;

    FOR l IN SELECT * FROM stock_count_line WHERE count_id = p_count ORDER BY line_no LOOP
        -- Variance is taken against the stock on hand now, not the snapshot, so later movements are not double counted.
        SELECT coalesce(on_hand_qty, 0) INTO v_on_hand FROM stock_balance
         WHERE warehouse_id = h.warehouse_id AND item_id = l.item_id;
        v_on_hand := coalesce(v_on_hand, 0);
        v_var := l.counted_qty - v_on_hand;
        IF v_var > 0 THEN
            IF l.unit_cost IS NULL THEN
                RAISE EXCEPTION 'COUNT_COST_REQUIRED: line % is above the books, so it needs a unit cost', l.line_no;
            END IF;
            v_led := post_stock_movement(h.company_id, h.plant_id, h.warehouse_id, l.item_id, 'ADJ_IN', v_var,
                'STOCK_COUNT', p_count, l.line_id, gen_random_uuid(), l.unit_cost, p_user, false, NULL);
        ELSIF v_var < 0 THEN
            v_led := post_stock_movement(h.company_id, h.plant_id, h.warehouse_id, l.item_id, 'ADJ_OUT', -v_var,
                'STOCK_COUNT', p_count, l.line_id, gen_random_uuid(), NULL, p_user, false, NULL);
        ELSE
            v_led := NULL;
        END IF;
        UPDATE stock_count_line SET posted_variance = v_var, posted_ledger_id = v_led WHERE line_id = l.line_id;
    END LOOP;

    UPDATE stock_count SET status = 'POSTED', approved_by = p_user, approved_at = now() WHERE count_id = p_count;
END;
$$ LANGUAGE plpgsql;

INSERT INTO permission (code, module, action) VALUES
    ('STOCK_COUNT.VIEW', 'STOCK', 'VIEW'), ('STOCK_COUNT.CREATE', 'STOCK', 'CREATE')
ON CONFLICT (code) DO NOTHING;
INSERT INTO role_permission (role_id, permission_id)
SELECT r.role_id, p.permission_id FROM role r, permission p
 WHERE r.code = 'ADMIN' AND p.code IN ('STOCK_COUNT.VIEW','STOCK_COUNT.CREATE')
ON CONFLICT DO NOTHING;

COMMIT;
