-- 025: sales orders (approval and credit check), customer receipts and outstanding.
-- Outstanding = posted invoices minus receipts. Invoices are added in the next Stage 2 step.

ALTER TABLE sales_order
    ADD COLUMN approved_by       uuid REFERENCES app_user(user_id),
    ADD COLUMN approved_at       timestamptz,
    ADD COLUMN credit_override_by uuid REFERENCES app_user(user_id);

CREATE TABLE sales_receipt (
    sales_receipt_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    plant_id        uuid NOT NULL REFERENCES plant(plant_id),
    fy_id           uuid NOT NULL REFERENCES financial_year(fy_id),
    doc_number      text NOT NULL,
    doc_date        date NOT NULL,
    customer_id     uuid NOT NULL REFERENCES customer(customer_id),
    amount          numeric(18,2) NOT NULL CHECK (amount > 0),
    created_by      uuid REFERENCES app_user(user_id),
    created_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (company_id, plant_id, fy_id, doc_number)
);

CREATE TRIGGER audit_sales_receipt AFTER INSERT ON sales_receipt
    FOR EACH ROW EXECUTE FUNCTION audit_row('sales_receipt_id');
CREATE TRIGGER sales_receipt_no_change BEFORE UPDATE OR DELETE ON sales_receipt
    FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE OR REPLACE FUNCTION customer_outstanding(p_company uuid, p_customer uuid) RETURNS numeric AS $$
    SELECT COALESCE((SELECT sum(net_value) FROM sales_invoice
                      WHERE company_id = p_company AND customer_id = p_customer AND status = 'POSTED'), 0)
         - COALESCE((SELECT sum(amount) FROM sales_receipt
                      WHERE company_id = p_company AND customer_id = p_customer), 0);
$$ LANGUAGE sql STABLE;

-- Approves a draft sales order. Refused if the order would take the customer over a set credit limit,
-- unless the approver also holds a CREDIT_OVERRIDE grant and asks for the override. A limit of zero means no limit.
CREATE OR REPLACE FUNCTION approve_sales_order(p_order uuid, p_user uuid, p_override boolean) RETURNS void AS $$
DECLARE
    v_status      text;
    v_creator     uuid;
    v_company     uuid;
    v_customer    uuid;
    v_total       numeric;
    v_limit       numeric;
    v_outstanding numeric;
    v_user_co     uuid;
BEGIN
    SELECT so.status, so.created_by, so.company_id, so.customer_id, so.total_value
      INTO v_status, v_creator, v_company, v_customer, v_total
      FROM sales_order so WHERE so.sales_order_id = p_order FOR UPDATE;
    SELECT company_id INTO v_user_co FROM app_user WHERE user_id = p_user;

    IF v_company IS NULL OR v_user_co IS DISTINCT FROM v_company THEN
        RAISE EXCEPTION 'SALES_ORDER_NOT_FOUND: sales order % is not in this company', p_order;
    END IF;
    IF v_status <> 'DRAFT' THEN
        RAISE EXCEPTION 'SALES_ORDER_NOT_DRAFT: sales order is %, only a draft can be approved', v_status;
    END IF;
    IF v_creator IS NOT DISTINCT FROM p_user THEN
        RAISE EXCEPTION 'SAME_USER_APPROVAL: the creator of a sales order cannot approve it';
    END IF;

    SELECT credit_limit INTO v_limit FROM customer WHERE customer_id = v_customer;
    v_outstanding := customer_outstanding(v_company, v_customer);

    IF v_limit > 0 AND v_outstanding + v_total > v_limit THEN
        IF NOT p_override THEN
            RAISE EXCEPTION 'CREDIT_LIMIT_EXCEEDED: limit % , outstanding %, this order %; the order would exceed the limit',
                v_limit, v_outstanding, v_total;
        END IF;
        IF NOT approval_granted(p_user, v_company, 'CREDIT_OVERRIDE') THEN
            RAISE EXCEPTION 'APPROVAL_NOT_GRANTED: this user has no approval grant for CREDIT_OVERRIDE';
        END IF;
        INSERT INTO audit_log (company_id, user_id, action, entity_type, entity_id, after_json, reason)
        VALUES (v_company, p_user, 'CREDIT_OVERRIDE', 'sales_order', p_order,
                jsonb_build_object('credit_limit', v_limit, 'outstanding', v_outstanding, 'order_total', v_total),
                'Credit limit overridden at order approval');
        UPDATE sales_order SET credit_override_by = p_user WHERE sales_order_id = p_order;
    END IF;

    UPDATE sales_order
       SET status = 'APPROVED', approved_by = p_user, approved_at = now(), updated_by = p_user, updated_at = now()
     WHERE sales_order_id = p_order;
END;
$$ LANGUAGE plpgsql;

INSERT INTO permission (code, module, action) VALUES
    ('RECEIPT.VIEW',   'SALES', 'VIEW'),
    ('RECEIPT.CREATE', 'SALES', 'CREATE')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id)
SELECT r.role_id, p.permission_id
  FROM role r CROSS JOIN permission p
 WHERE r.code = 'ADMIN' AND p.code IN ('RECEIPT.VIEW', 'RECEIPT.CREATE')
   AND NOT EXISTS (SELECT 1 FROM role_permission rp WHERE rp.role_id = r.role_id AND rp.permission_id = p.permission_id);
