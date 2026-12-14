-- 035: Stage 2A. Rate-change alert setting, receipt acknowledgement, and purchase orders with approval.
BEGIN;

-- Rate-change alert: a receipt rate that moves more than this percentage from the last rate for the same supplier and item needs confirmation.
ALTER TABLE company ADD COLUMN rate_alert_pct numeric(5,2) NOT NULL DEFAULT 10 CHECK (rate_alert_pct > 0 AND rate_alert_pct <= 100);

-- Records that the person confirmed a changed rate when the receipt was posted.
ALTER TABLE goods_receipt ADD COLUMN rate_alert_acknowledged boolean NOT NULL DEFAULT false;

CREATE TABLE purchase_order (
    purchase_order_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id        uuid NOT NULL REFERENCES company(company_id),
    plant_id          uuid NOT NULL REFERENCES plant(plant_id),
    fy_id             uuid NOT NULL REFERENCES financial_year(fy_id),
    doc_number        text NOT NULL,
    doc_date          date NOT NULL,
    supplier_id       uuid NOT NULL REFERENCES supplier(supplier_id),
    status            text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SUBMITTED','APPROVED','CANCELLED')),
    total_value       numeric(18,2) NOT NULL DEFAULT 0,
    created_by        uuid REFERENCES app_user(user_id),
    submitted_by      uuid REFERENCES app_user(user_id),
    submitted_at      timestamptz,
    approved_by       uuid REFERENCES app_user(user_id),
    approved_at       timestamptz,
    last_note         text,
    UNIQUE (company_id, plant_id, fy_id, doc_number)
);

CREATE TABLE purchase_order_line (
    purchase_order_line_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id        uuid NOT NULL REFERENCES company(company_id),
    purchase_order_id uuid NOT NULL REFERENCES purchase_order(purchase_order_id) ON DELETE CASCADE,
    line_no           integer NOT NULL CHECK (line_no > 0),
    item_id           uuid NOT NULL REFERENCES item(item_id),
    uom_id            uuid NOT NULL REFERENCES uom(uom_id),
    qty               numeric(18,3) NOT NULL CHECK (qty > 0),
    rate              numeric(18,4) NOT NULL CHECK (rate >= 0),
    line_value        numeric(18,2) NOT NULL CHECK (line_value >= 0),
    UNIQUE (purchase_order_id, line_no)
);

CREATE TRIGGER audit_purchase_order AFTER INSERT OR UPDATE OR DELETE ON purchase_order
    FOR EACH ROW EXECUTE FUNCTION audit_row('purchase_order_id');
CREATE TRIGGER audit_purchase_order_line AFTER INSERT OR UPDATE OR DELETE ON purchase_order_line
    FOR EACH ROW EXECUTE FUNCTION audit_row('purchase_order_line_id');

INSERT INTO permission (code, module, action) VALUES
    ('PURCHASE_ORDER.VIEW',    'PURCHASE', 'VIEW'),
    ('PURCHASE_ORDER.CREATE',  'PURCHASE', 'CREATE'),
    ('PURCHASE_ORDER.EDIT',    'PURCHASE', 'EDIT'),
    ('PURCHASE_ORDER.APPROVE', 'PURCHASE', 'APPROVE')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id)
SELECT r.role_id, p.permission_id FROM role r JOIN permission p ON TRUE
 WHERE r.code = 'ADMIN' AND p.code LIKE 'PURCHASE_ORDER.%'
ON CONFLICT DO NOTHING;

COMMIT;
