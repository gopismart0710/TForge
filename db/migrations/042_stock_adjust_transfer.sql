-- 042 (Stage 5A): stock adjustments and stock transfers.
-- Adjustment: maker-checker, approve and post in one step; reasons are fixed codes; increases carry a unit cost.
-- Transfer: DRAFT -> APPROVED -> IN_TRANSIT (dispatched, value leaves the sending store) -> RECEIVED (value arrives).
BEGIN;

-- 1. New approval types (the grant check list is extended, the rest is kept as it was)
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
    'STOCK_ADJUSTMENT', 'STOCK_TRANSFER'));

-- 2. Adjustments
CREATE TABLE stock_adjustment (
    adjustment_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id    uuid NOT NULL REFERENCES company(company_id),
    plant_id      uuid NOT NULL REFERENCES plant(plant_id),
    fy_id         uuid NOT NULL REFERENCES financial_year(fy_id),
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

CREATE TABLE stock_adjustment_line (
    line_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    adjustment_id uuid NOT NULL REFERENCES stock_adjustment(adjustment_id) ON DELETE CASCADE,
    company_id    uuid NOT NULL REFERENCES company(company_id),
    line_no       integer NOT NULL,
    warehouse_id  uuid NOT NULL REFERENCES warehouse(warehouse_id),
    item_id       uuid NOT NULL REFERENCES item(item_id),
    qty           numeric(18,3) NOT NULL CHECK (qty <> 0),
    unit_cost     numeric(18,4) CHECK (unit_cost IS NULL OR unit_cost >= 0),
    reason_code   text NOT NULL CHECK (reason_code IN ('FOUND','COUNT','DAMAGED','EXPIRED','LOST','OTHER')),
    remarks       text,
    posted_ledger_id bigint,
    CHECK (qty < 0 OR unit_cost IS NOT NULL),           -- an increase must say what it costs
    UNIQUE (adjustment_id, line_no)
);

-- 3. Transfers
CREATE TABLE stock_transfer (
    transfer_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id        uuid NOT NULL REFERENCES company(company_id),
    fy_id             uuid NOT NULL REFERENCES financial_year(fy_id),
    doc_number        text NOT NULL,
    doc_date          date NOT NULL,
    status            text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','APPROVED','IN_TRANSIT','RECEIVED')),
    from_warehouse_id uuid NOT NULL REFERENCES warehouse(warehouse_id),
    to_warehouse_id   uuid NOT NULL REFERENCES warehouse(warehouse_id),
    remarks           text,
    created_by        uuid REFERENCES app_user(user_id),
    created_at        timestamptz NOT NULL DEFAULT now(),
    approved_by       uuid REFERENCES app_user(user_id),
    approved_at       timestamptz,
    dispatched_by     uuid REFERENCES app_user(user_id),
    dispatched_at     timestamptz,
    received_by       uuid REFERENCES app_user(user_id),
    received_at       timestamptz,
    UNIQUE (company_id, doc_number),
    CHECK (from_warehouse_id <> to_warehouse_id)
);

CREATE TABLE stock_transfer_line (
    line_id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    transfer_id       uuid NOT NULL REFERENCES stock_transfer(transfer_id) ON DELETE CASCADE,
    company_id        uuid NOT NULL REFERENCES company(company_id),
    line_no           integer NOT NULL,
    item_id           uuid NOT NULL REFERENCES item(item_id),
    qty               numeric(18,3) NOT NULL CHECK (qty > 0),
    dispatched_value  numeric(18,2),
    dispatched_ledger_id bigint,
    received_ledger_id   bigint,
    UNIQUE (transfer_id, line_no)
);

CREATE TRIGGER audit_stock_adjustment AFTER INSERT OR UPDATE OR DELETE ON stock_adjustment
    FOR EACH ROW EXECUTE FUNCTION audit_row('adjustment_id');
CREATE TRIGGER audit_stock_adjustment_line AFTER INSERT OR UPDATE OR DELETE ON stock_adjustment_line
    FOR EACH ROW EXECUTE FUNCTION audit_row('line_id');
CREATE TRIGGER audit_stock_transfer AFTER INSERT OR UPDATE OR DELETE ON stock_transfer
    FOR EACH ROW EXECUTE FUNCTION audit_row('transfer_id');
CREATE TRIGGER audit_stock_transfer_line AFTER INSERT OR UPDATE OR DELETE ON stock_transfer_line
    FOR EACH ROW EXECUTE FUNCTION audit_row('line_id');

-- 4. Posting functions
CREATE OR REPLACE FUNCTION approve_and_post_stock_adjustment(p_adj uuid, p_user uuid) RETURNS void AS $$
DECLARE
    h        stock_adjustment%ROWTYPE;
    l        record;
    v_user_co uuid;
    v_plant  uuid;
    v_led    bigint;
BEGIN
    SELECT * INTO h FROM stock_adjustment WHERE adjustment_id = p_adj FOR UPDATE;
    SELECT company_id INTO v_user_co FROM app_user WHERE user_id = p_user;
    IF h.adjustment_id IS NULL OR v_user_co IS DISTINCT FROM h.company_id THEN
        RAISE EXCEPTION 'ADJUSTMENT_NOT_FOUND: stock adjustment % is not in this company', p_adj;
    END IF;
    IF h.status <> 'DRAFT' THEN
        RAISE EXCEPTION 'ADJUSTMENT_NOT_DRAFT: stock adjustment is %, only a draft can be approved', h.status;
    END IF;
    IF h.created_by IS NOT DISTINCT FROM p_user THEN
        RAISE EXCEPTION 'SAME_USER_APPROVAL: the creator of a stock adjustment cannot approve it';
    END IF;
    IF NOT approval_granted(p_user, h.company_id, 'STOCK_ADJUSTMENT') THEN
        RAISE EXCEPTION 'APPROVAL_NOT_GRANTED: this user has no approval grant for STOCK_ADJUSTMENT';
    END IF;

    FOR l IN SELECT * FROM stock_adjustment_line WHERE adjustment_id = p_adj ORDER BY line_no LOOP
        SELECT plant_id INTO v_plant FROM warehouse WHERE warehouse_id = l.warehouse_id;
        IF v_plant IS DISTINCT FROM h.plant_id THEN
            RAISE EXCEPTION 'WAREHOUSE_PLANT: line % warehouse belongs to another plant', l.line_no;
        END IF;
        IF l.qty > 0 THEN
            v_led := post_stock_movement(h.company_id, h.plant_id, l.warehouse_id, l.item_id, 'ADJ_IN', l.qty,
                'STOCK_ADJUSTMENT', p_adj, l.line_id, gen_random_uuid(), l.unit_cost, p_user, false, NULL);
        ELSE
            v_led := post_stock_movement(h.company_id, h.plant_id, l.warehouse_id, l.item_id, 'ADJ_OUT', -l.qty,
                'STOCK_ADJUSTMENT', p_adj, l.line_id, gen_random_uuid(), NULL, p_user, false, NULL);
        END IF;
        UPDATE stock_adjustment_line SET posted_ledger_id = v_led WHERE line_id = l.line_id;
    END LOOP;

    UPDATE stock_adjustment SET status = 'POSTED', approved_by = p_user, approved_at = now()
     WHERE adjustment_id = p_adj;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION approve_stock_transfer(p_tr uuid, p_user uuid) RETURNS void AS $$
DECLARE
    h stock_transfer%ROWTYPE;
    v_user_co uuid;
BEGIN
    SELECT * INTO h FROM stock_transfer WHERE transfer_id = p_tr FOR UPDATE;
    SELECT company_id INTO v_user_co FROM app_user WHERE user_id = p_user;
    IF h.transfer_id IS NULL OR v_user_co IS DISTINCT FROM h.company_id THEN
        RAISE EXCEPTION 'TRANSFER_NOT_FOUND: stock transfer % is not in this company', p_tr;
    END IF;
    IF h.status <> 'DRAFT' THEN
        RAISE EXCEPTION 'TRANSFER_NOT_DRAFT: stock transfer is %, only a draft can be approved', h.status;
    END IF;
    IF h.created_by IS NOT DISTINCT FROM p_user THEN
        RAISE EXCEPTION 'SAME_USER_APPROVAL: the creator of a stock transfer cannot approve it';
    END IF;
    IF NOT approval_granted(p_user, h.company_id, 'STOCK_TRANSFER') THEN
        RAISE EXCEPTION 'APPROVAL_NOT_GRANTED: this user has no approval grant for STOCK_TRANSFER';
    END IF;
    UPDATE stock_transfer SET status = 'APPROVED', approved_by = p_user, approved_at = now() WHERE transfer_id = p_tr;
END;
$$ LANGUAGE plpgsql;

-- Dispatch: the goods leave the sending store at their current cost and are in transit.
CREATE OR REPLACE FUNCTION dispatch_stock_transfer(p_tr uuid, p_user uuid) RETURNS void AS $$
DECLARE
    h stock_transfer%ROWTYPE;
    l record;
    v_from_plant uuid;
    v_led bigint;
    v_val numeric;
BEGIN
    SELECT * INTO h FROM stock_transfer WHERE transfer_id = p_tr FOR UPDATE;
    IF h.transfer_id IS NULL OR h.company_id <> (SELECT company_id FROM app_user WHERE user_id = p_user) THEN
        RAISE EXCEPTION 'TRANSFER_NOT_FOUND: stock transfer % is not in this company', p_tr;
    END IF;
    IF h.status <> 'APPROVED' THEN
        RAISE EXCEPTION 'TRANSFER_NOT_APPROVED: stock transfer is %, it must be approved before dispatch', h.status;
    END IF;
    SELECT plant_id INTO v_from_plant FROM warehouse WHERE warehouse_id = h.from_warehouse_id;

    FOR l IN SELECT * FROM stock_transfer_line WHERE transfer_id = p_tr ORDER BY line_no LOOP
        v_led := post_stock_movement(h.company_id, v_from_plant, h.from_warehouse_id, l.item_id, 'TRANSFER_OUT', l.qty,
            'STOCK_TRANSFER', p_tr, l.line_id, gen_random_uuid(), NULL, p_user, false, NULL);
        SELECT value_amount INTO v_val FROM stock_ledger WHERE ledger_id = v_led;
        UPDATE stock_transfer_line SET dispatched_value = v_val, dispatched_ledger_id = v_led WHERE line_id = l.line_id;
    END LOOP;

    UPDATE stock_transfer SET status = 'IN_TRANSIT', dispatched_by = p_user, dispatched_at = now() WHERE transfer_id = p_tr;
END;
$$ LANGUAGE plpgsql;

-- Receive: the goods arrive at the receiving store at the value they left with.
CREATE OR REPLACE FUNCTION receive_stock_transfer(p_tr uuid, p_user uuid) RETURNS void AS $$
DECLARE
    h stock_transfer%ROWTYPE;
    l record;
    v_to_plant uuid;
    v_led bigint;
BEGIN
    SELECT * INTO h FROM stock_transfer WHERE transfer_id = p_tr FOR UPDATE;
    IF h.transfer_id IS NULL OR h.company_id <> (SELECT company_id FROM app_user WHERE user_id = p_user) THEN
        RAISE EXCEPTION 'TRANSFER_NOT_FOUND: stock transfer % is not in this company', p_tr;
    END IF;
    IF h.status <> 'IN_TRANSIT' THEN
        RAISE EXCEPTION 'TRANSFER_NOT_IN_TRANSIT: stock transfer is %, only goods in transit can be received', h.status;
    END IF;
    SELECT plant_id INTO v_to_plant FROM warehouse WHERE warehouse_id = h.to_warehouse_id;

    FOR l IN SELECT * FROM stock_transfer_line WHERE transfer_id = p_tr ORDER BY line_no LOOP
        v_led := post_stock_movement(h.company_id, v_to_plant, h.to_warehouse_id, l.item_id, 'TRANSFER_IN', l.qty,
            'STOCK_TRANSFER', p_tr, l.line_id, gen_random_uuid(), NULL, p_user, false, l.dispatched_value);
        UPDATE stock_transfer_line SET received_ledger_id = v_led WHERE line_id = l.line_id;
    END LOOP;

    UPDATE stock_transfer SET status = 'RECEIVED', received_by = p_user, received_at = now() WHERE transfer_id = p_tr;
END;
$$ LANGUAGE plpgsql;

-- 5. Permissions (admin role)
INSERT INTO permission (code, module, action) VALUES
    ('STOCK_ADJ.VIEW', 'STOCK', 'VIEW'), ('STOCK_ADJ.CREATE', 'STOCK', 'CREATE'),
    ('STOCK_TRF.VIEW', 'STOCK', 'VIEW'), ('STOCK_TRF.CREATE', 'STOCK', 'CREATE'),
    ('STOCK_TRF.MOVE', 'STOCK', 'MOVE')
ON CONFLICT (code) DO NOTHING;
INSERT INTO role_permission (role_id, permission_id)
SELECT r.role_id, p.permission_id FROM role r, permission p
 WHERE r.code = 'ADMIN' AND p.code IN ('STOCK_ADJ.VIEW','STOCK_ADJ.CREATE','STOCK_TRF.VIEW','STOCK_TRF.CREATE','STOCK_TRF.MOVE')
ON CONFLICT DO NOTHING;

COMMIT;
