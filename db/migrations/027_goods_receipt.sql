-- 027: goods receipt (inward) with a supplier document checklist.
-- Stock is posted at the received quantity and the receipt rate (D1). Receipts are append-only.
-- Supplier document rules say which documents must be ticked before a receipt can be posted.

BEGIN;

INSERT INTO permission (code, module, action) VALUES
    ('GOODS_RECEIPT.VIEW',   'PURCHASE', 'VIEW'),
    ('GOODS_RECEIPT.CREATE', 'PURCHASE', 'CREATE')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id)
SELECT r.role_id, p.permission_id FROM role r JOIN permission p ON TRUE
 WHERE r.code = 'ADMIN' AND p.code IN ('GOODS_RECEIPT.VIEW', 'GOODS_RECEIPT.CREATE')
ON CONFLICT DO NOTHING;

CREATE TABLE supplier_document_rule (
    supplier_document_rule_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id   uuid NOT NULL REFERENCES company(company_id),
    supplier_id  uuid NOT NULL REFERENCES supplier(supplier_id),
    doc_code     text NOT NULL CHECK (doc_code IN ('INVOICE','EWAY_BILL','DELIVERY_CHALLAN','TEST_CERTIFICATE',
                                                   'MILL_CERTIFICATE','COUNTRY_OF_ORIGIN','PACKING_LIST','OTHER')),
    is_required  boolean NOT NULL,
    set_by       uuid REFERENCES app_user(user_id),
    set_at       timestamptz NOT NULL DEFAULT now(),
    UNIQUE (supplier_id, doc_code)
);
CREATE TRIGGER audit_supplier_document_rule AFTER INSERT OR UPDATE ON supplier_document_rule
    FOR EACH ROW EXECUTE FUNCTION audit_row('supplier_document_rule_id');

CREATE TABLE goods_receipt (
    goods_receipt_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id       uuid NOT NULL REFERENCES company(company_id),
    plant_id         uuid NOT NULL REFERENCES plant(plant_id),
    fy_id            uuid NOT NULL REFERENCES financial_year(fy_id),
    doc_number       text NOT NULL,
    doc_date         date NOT NULL,
    supplier_id      uuid NOT NULL REFERENCES supplier(supplier_id),
    warehouse_id     uuid NOT NULL REFERENCES warehouse(warehouse_id),
    supplier_invoice_no   text,
    supplier_invoice_date date,
    total_value      numeric(18,2) NOT NULL DEFAULT 0 CHECK (total_value >= 0),
    posted_by        uuid REFERENCES app_user(user_id),
    posted_at        timestamptz NOT NULL DEFAULT now(),
    UNIQUE (company_id, plant_id, fy_id, doc_number)
);

CREATE TABLE goods_receipt_line (
    goods_receipt_line_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    goods_receipt_id uuid NOT NULL REFERENCES goods_receipt(goods_receipt_id),
    line_no          integer NOT NULL CHECK (line_no > 0),
    item_id          uuid NOT NULL REFERENCES item(item_id),
    qty              numeric(18,3) NOT NULL CHECK (qty > 0),
    unit_rate        numeric(18,4) NOT NULL CHECK (unit_rate >= 0),
    line_value       numeric(18,2) NOT NULL CHECK (line_value >= 0),
    UNIQUE (goods_receipt_id, line_no)
);

CREATE TABLE goods_receipt_document (
    goods_receipt_id uuid NOT NULL REFERENCES goods_receipt(goods_receipt_id),
    doc_code         text NOT NULL CHECK (doc_code IN ('INVOICE','EWAY_BILL','DELIVERY_CHALLAN','TEST_CERTIFICATE',
                                                       'MILL_CERTIFICATE','COUNTRY_OF_ORIGIN','PACKING_LIST','OTHER')),
    PRIMARY KEY (goods_receipt_id, doc_code)
);

CREATE TRIGGER audit_goods_receipt AFTER INSERT ON goods_receipt
    FOR EACH ROW EXECUTE FUNCTION audit_row('goods_receipt_id');
CREATE TRIGGER goods_receipt_no_change BEFORE UPDATE OR DELETE ON goods_receipt
    FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER goods_receipt_line_no_change BEFORE UPDATE OR DELETE ON goods_receipt_line
    FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER goods_receipt_document_no_change BEFORE UPDATE OR DELETE ON goods_receipt_document
    FOR EACH ROW EXECUTE FUNCTION forbid_change();

COMMIT;
