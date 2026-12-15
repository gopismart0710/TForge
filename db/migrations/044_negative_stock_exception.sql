-- Stage 5 part 1: negative stock exception requests and admin approval (Option B).
-- Part 1 records requests and approvals only. Posting does not yet allow negative stock; that comes
-- with valuation at average cost in part 2, so nothing can go negative before it is valued.
BEGIN;

CREATE TABLE stock_negative_exception (
    exception_id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    plant_id        uuid NOT NULL REFERENCES plant(plant_id),
    warehouse_id    uuid NOT NULL REFERENCES warehouse(warehouse_id),
    item_id         uuid NOT NULL REFERENCES item(item_id),
    qty             numeric(18,3) NOT NULL CHECK (qty > 0),
    source_doc_type text NOT NULL CHECK (source_doc_type IN ('ISSUE_PROD','ISSUE_DISPATCH','ISSUE_VENDOR','TRANSFER_OUT','ADJ_OUT')),
    source_doc_id   uuid,
    reason          text NOT NULL CHECK (length(btrim(reason)) > 0),
    status          text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','APPROVED','REJECTED','USED')),
    requested_by    uuid NOT NULL REFERENCES app_user(user_id),
    requested_at    timestamptz NOT NULL DEFAULT now(),
    approved_by     uuid REFERENCES app_user(user_id),
    approved_at     timestamptz,
    used_ledger_id  bigint,
    CHECK (approved_by IS NULL OR approved_by <> requested_by)
);
CREATE INDEX stock_negative_exception_company_idx ON stock_negative_exception (company_id, status);

CREATE TRIGGER audit_stock_negative_exception AFTER INSERT OR UPDATE OR DELETE ON stock_negative_exception
    FOR EACH ROW EXECUTE FUNCTION audit_row('exception_id');

INSERT INTO permission (code, module, action) VALUES
    ('STOCK_NEG.REQUEST', 'STOCK', 'CREATE'), ('STOCK_NEG.APPROVE', 'STOCK', 'APPROVE')
ON CONFLICT (code) DO NOTHING;
INSERT INTO role_permission (role_id, permission_id)
SELECT r.role_id, p.permission_id FROM role r, permission p
 WHERE r.code = 'ADMIN' AND p.code IN ('STOCK_NEG.REQUEST','STOCK_NEG.APPROVE')
ON CONFLICT DO NOTHING;

-- Approve or reject a request. The person who asked cannot decide it. Only a new request can be decided.
CREATE OR REPLACE FUNCTION decide_negative_exception(p_exception uuid, p_user uuid, p_reject boolean DEFAULT false) RETURNS void AS $$
DECLARE
    e         stock_negative_exception%ROWTYPE;
    v_user_co uuid;
BEGIN
    SELECT * INTO e FROM stock_negative_exception WHERE exception_id = p_exception FOR UPDATE;
    SELECT company_id INTO v_user_co FROM app_user WHERE user_id = p_user;
    IF e.exception_id IS NULL OR v_user_co IS DISTINCT FROM e.company_id THEN
        RAISE EXCEPTION 'EXCEPTION_NOT_FOUND: negative stock request % is not in this company', p_exception;
    END IF;
    IF e.status <> 'REQUESTED' THEN
        RAISE EXCEPTION 'EXCEPTION_NOT_REQUESTED: request is %, only a new request can be decided', e.status;
    END IF;
    IF e.requested_by = p_user THEN
        RAISE EXCEPTION 'SAME_USER_APPROVAL: the person who asked for the exception cannot decide it';
    END IF;
    UPDATE stock_negative_exception
       SET status = CASE WHEN p_reject THEN 'REJECTED' ELSE 'APPROVED' END,
           approved_by = p_user, approved_at = now()
     WHERE exception_id = p_exception;
END;
$$ LANGUAGE plpgsql;

COMMIT;
