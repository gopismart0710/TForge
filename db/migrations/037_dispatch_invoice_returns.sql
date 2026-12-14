-- 037: dispatch (delivery challan) with the invoice posted on dispatch, posted invoices locked,
-- and sales returns against an invoice with a credit note (Stage 3).

-- Invoice header: link to the order and challan, and the GST split and place of supply, so the
-- print layouts and reports read the same figures as the screens.
ALTER TABLE sales_invoice
    ADD COLUMN sales_order_id       uuid REFERENCES sales_order(sales_order_id),
    ADD COLUMN cgst                 numeric(18,2) NOT NULL DEFAULT 0,
    ADD COLUMN sgst                 numeric(18,2) NOT NULL DEFAULT 0,
    ADD COLUMN igst                 numeric(18,2) NOT NULL DEFAULT 0,
    ADD COLUMN place_of_supply      text;

ALTER TABLE sales_invoice_line
    ADD COLUMN company_id           uuid REFERENCES company(company_id),
    ADD COLUMN cgst                 numeric(18,2) NOT NULL DEFAULT 0,
    ADD COLUMN sgst                 numeric(18,2) NOT NULL DEFAULT 0,
    ADD COLUMN igst                 numeric(18,2) NOT NULL DEFAULT 0;
UPDATE sales_invoice_line sil SET company_id = si.company_id
  FROM sales_invoice si WHERE si.sales_invoice_id = sil.sales_invoice_id;
-- A line takes its company from its invoice when the writer does not give one.
CREATE OR REPLACE FUNCTION sales_invoice_line_company() RETURNS trigger AS $$
BEGIN
    IF NEW.company_id IS NULL THEN
        SELECT company_id INTO NEW.company_id FROM sales_invoice WHERE sales_invoice_id = NEW.sales_invoice_id;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER sales_invoice_line_company BEFORE INSERT ON sales_invoice_line
    FOR EACH ROW EXECUTE FUNCTION sales_invoice_line_company();
ALTER TABLE sales_invoice_line ALTER COLUMN company_id SET NOT NULL;

-- Delivery challan: what left the finished store, at its stock cost. Append-only once posted.
CREATE TABLE delivery_challan (
    delivery_challan_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id          uuid NOT NULL REFERENCES company(company_id),
    plant_id            uuid NOT NULL REFERENCES plant(plant_id),
    fy_id               uuid NOT NULL REFERENCES financial_year(fy_id),
    doc_number          text NOT NULL,
    doc_date            date NOT NULL,
    sales_order_id      uuid NOT NULL REFERENCES sales_order(sales_order_id),
    customer_id         uuid NOT NULL REFERENCES customer(customer_id),
    warehouse_id        uuid NOT NULL REFERENCES warehouse(warehouse_id),
    total_cost          numeric(18,2) NOT NULL DEFAULT 0,
    posted_by           uuid REFERENCES app_user(user_id),
    posted_at           timestamptz NOT NULL DEFAULT now(),
    UNIQUE (company_id, plant_id, fy_id, doc_number)
);

CREATE TABLE delivery_challan_line (
    delivery_challan_line_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id          uuid NOT NULL REFERENCES company(company_id),
    delivery_challan_id uuid NOT NULL REFERENCES delivery_challan(delivery_challan_id),
    line_no             integer NOT NULL CHECK (line_no > 0),
    sales_order_line_id uuid NOT NULL REFERENCES sales_order_line(sales_order_line_id),
    item_id             uuid NOT NULL REFERENCES item(item_id),
    qty                 numeric(18,3) NOT NULL CHECK (qty > 0),
    unit_cost           numeric(18,4) NOT NULL CHECK (unit_cost >= 0),
    cost_value          numeric(18,2) NOT NULL CHECK (cost_value >= 0),
    UNIQUE (delivery_challan_id, line_no)
);

ALTER TABLE sales_invoice
    ADD COLUMN delivery_challan_id uuid REFERENCES delivery_challan(delivery_challan_id);

-- Sales return against an invoice, with its credit note. Append-only.
CREATE TABLE sales_return (
    sales_return_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id          uuid NOT NULL REFERENCES company(company_id),
    plant_id            uuid NOT NULL REFERENCES plant(plant_id),
    fy_id               uuid NOT NULL REFERENCES financial_year(fy_id),
    doc_number          text NOT NULL,
    doc_date            date NOT NULL,
    sales_invoice_id    uuid NOT NULL REFERENCES sales_invoice(sales_invoice_id),
    customer_id         uuid NOT NULL REFERENCES customer(customer_id),
    warehouse_id        uuid NOT NULL REFERENCES warehouse(warehouse_id),
    taxable_value       numeric(18,2) NOT NULL CHECK (taxable_value >= 0),
    tax_value           numeric(18,2) NOT NULL CHECK (tax_value >= 0),
    cgst                numeric(18,2) NOT NULL DEFAULT 0,
    sgst                numeric(18,2) NOT NULL DEFAULT 0,
    igst                numeric(18,2) NOT NULL DEFAULT 0,
    rounding_off        numeric(18,2) NOT NULL DEFAULT 0,
    net_value           numeric(18,2) NOT NULL,
    posted_by           uuid REFERENCES app_user(user_id),
    posted_at           timestamptz NOT NULL DEFAULT now(),
    UNIQUE (company_id, plant_id, fy_id, doc_number),
    CHECK (net_value = taxable_value + tax_value + rounding_off)
);

CREATE TABLE sales_return_line (
    sales_return_line_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id          uuid NOT NULL REFERENCES company(company_id),
    sales_return_id     uuid NOT NULL REFERENCES sales_return(sales_return_id),
    line_no             integer NOT NULL CHECK (line_no > 0),
    sales_invoice_line_id uuid NOT NULL REFERENCES sales_invoice_line(sales_invoice_line_id),
    item_id             uuid NOT NULL REFERENCES item(item_id),
    qty                 numeric(18,3) NOT NULL CHECK (qty > 0),
    taxable_value       numeric(18,2) NOT NULL CHECK (taxable_value >= 0),
    tax_value           numeric(18,2) NOT NULL CHECK (tax_value >= 0),
    cgst                numeric(18,2) NOT NULL DEFAULT 0,
    sgst                numeric(18,2) NOT NULL DEFAULT 0,
    igst                numeric(18,2) NOT NULL DEFAULT 0,
    unit_cost           numeric(18,4) NOT NULL CHECK (unit_cost >= 0),
    cost_value          numeric(18,2) NOT NULL CHECK (cost_value >= 0),
    UNIQUE (sales_return_id, line_no)
);

-- Append-only and audited.
CREATE TRIGGER delivery_challan_no_change BEFORE UPDATE OR DELETE ON delivery_challan
    FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER delivery_challan_line_no_change BEFORE UPDATE OR DELETE ON delivery_challan_line
    FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER sales_return_no_change BEFORE UPDATE OR DELETE ON sales_return
    FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER sales_return_line_no_change BEFORE UPDATE OR DELETE ON sales_return_line
    FOR EACH ROW EXECUTE FUNCTION forbid_change();
CREATE TRIGGER audit_delivery_challan AFTER INSERT ON delivery_challan
    FOR EACH ROW EXECUTE FUNCTION audit_row('delivery_challan_id');
CREATE TRIGGER audit_delivery_challan_line AFTER INSERT ON delivery_challan_line
    FOR EACH ROW EXECUTE FUNCTION audit_row('delivery_challan_line_id');
CREATE TRIGGER audit_sales_return AFTER INSERT ON sales_return
    FOR EACH ROW EXECUTE FUNCTION audit_row('sales_return_id');
CREATE TRIGGER audit_sales_return_line AFTER INSERT ON sales_return_line
    FOR EACH ROW EXECUTE FUNCTION audit_row('sales_return_line_id');

-- A posted invoice is locked: its header cannot change or be removed, and neither can its lines.
CREATE TRIGGER sales_invoice_posted_lock BEFORE UPDATE OR DELETE ON sales_invoice
    FOR EACH ROW WHEN (OLD.status = 'POSTED') EXECUTE FUNCTION forbid_change();
CREATE TRIGGER sales_invoice_line_lock BEFORE UPDATE OR DELETE ON sales_invoice_line
    FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Outstanding now also deducts credit notes. Invoices are the only source of debit.
CREATE OR REPLACE FUNCTION customer_outstanding(p_company uuid, p_customer uuid) RETURNS numeric AS $$
    SELECT COALESCE((SELECT sum(net_value) FROM sales_invoice
                      WHERE company_id = p_company AND customer_id = p_customer AND status = 'POSTED'), 0)
         - COALESCE((SELECT sum(amount) FROM sales_receipt
                      WHERE company_id = p_company AND customer_id = p_customer), 0)
         - COALESCE((SELECT sum(net_value) FROM sales_return
                      WHERE company_id = p_company AND customer_id = p_customer), 0);
$$ LANGUAGE sql STABLE;

INSERT INTO permission (code, module, action) VALUES
    ('DISPATCH.VIEW',       'SALES', 'VIEW'),
    ('DISPATCH.CREATE',     'SALES', 'CREATE'),
    ('INVOICE.VIEW',        'SALES', 'VIEW'),
    ('SALES_RETURN.CREATE', 'SALES', 'CREATE')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id)
SELECT r.role_id, p.permission_id FROM role r, permission p
 WHERE r.code = 'ADMIN' AND p.code IN ('DISPATCH.VIEW', 'DISPATCH.CREATE', 'INVOICE.VIEW', 'SALES_RETURN.CREATE');
