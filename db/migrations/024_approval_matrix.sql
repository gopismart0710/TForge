-- 024: approval matrix. An approval needs both the role permission (e.g. BOM.APPROVE) and a grant here
-- for that approval type. Grants are per user for now; role-based grants follow when roles are confirmed.

CREATE TABLE approval_grant (
    approval_grant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    user_id         uuid NOT NULL REFERENCES app_user(user_id),
    approval_type   text NOT NULL CHECK (approval_type IN (
                        'PURCHASE_ORDER', 'BOM', 'INVOICE', 'INVOICE_RETURN', 'VENDOR_ISSUE', 'CREDIT_OVERRIDE')),
    granted_by      uuid REFERENCES app_user(user_id),
    granted_at      timestamptz NOT NULL DEFAULT now(),
    revoked_by      uuid REFERENCES app_user(user_id),
    revoked_at      timestamptz
);

-- One active grant per user and approval type.
CREATE UNIQUE INDEX approval_grant_active_uq ON approval_grant (user_id, approval_type) WHERE revoked_at IS NULL;

CREATE TRIGGER audit_approval_grant AFTER INSERT OR UPDATE OR DELETE ON approval_grant
    FOR EACH ROW EXECUTE FUNCTION audit_row('approval_grant_id');

-- Grants may be revoked, never changed in any other way, and never deleted.
CREATE OR REPLACE FUNCTION guard_approval_grant() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'APPROVAL_GRANT_DELETE: approval grants are revoked, not deleted';
    END IF;
    IF NEW.company_id IS DISTINCT FROM OLD.company_id OR NEW.user_id IS DISTINCT FROM OLD.user_id
       OR NEW.approval_type IS DISTINCT FROM OLD.approval_type OR NEW.granted_at IS DISTINCT FROM OLD.granted_at
       OR NEW.granted_by IS DISTINCT FROM OLD.granted_by THEN
        RAISE EXCEPTION 'APPROVAL_GRANT_FIXED: only revocation can change an approval grant';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER approval_grant_guard BEFORE UPDATE OR DELETE ON approval_grant
    FOR EACH ROW EXECUTE FUNCTION guard_approval_grant();

-- True when the user is active, in the company, and holds an active grant for the approval type.
CREATE OR REPLACE FUNCTION approval_granted(p_user uuid, p_company uuid, p_type text) RETURNS boolean AS $$
    SELECT EXISTS (
        SELECT 1
          FROM approval_grant g JOIN app_user u ON u.user_id = g.user_id
         WHERE g.user_id = p_user AND g.company_id = p_company AND g.approval_type = p_type
           AND g.revoked_at IS NULL AND u.is_active AND u.company_id = p_company
    );
$$ LANGUAGE sql STABLE;

INSERT INTO permission (code, module, action) VALUES
    ('APPROVAL.VIEW',   'ADMIN', 'VIEW'),
    ('APPROVAL.MANAGE', 'ADMIN', 'EDIT')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id)
SELECT r.role_id, p.permission_id
  FROM role r CROSS JOIN permission p
 WHERE r.code = 'ADMIN' AND p.code IN ('APPROVAL.VIEW', 'APPROVAL.MANAGE')
   AND NOT EXISTS (SELECT 1 FROM role_permission rp WHERE rp.role_id = r.role_id AND rp.permission_id = p.permission_id);

-- BOM approval now also needs a grant for BOM (on top of BOM.APPROVE and the creator rule).
CREATE OR REPLACE FUNCTION approve_bom_version(p_bom_version uuid, p_user uuid) RETURNS void AS $$
DECLARE
    v_status   text;
    v_creator  uuid;
    v_company  uuid;
    v_user_co  uuid;
BEGIN
    SELECT bv.status, bv.created_by, bh.company_id
      INTO v_status, v_creator, v_company
      FROM bom_version bv JOIN bom_header bh USING (bom_id)
     WHERE bv.bom_version_id = p_bom_version
       FOR UPDATE OF bv;
    SELECT company_id INTO v_user_co FROM app_user WHERE user_id = p_user;

    IF v_company IS NULL OR v_user_co IS DISTINCT FROM v_company THEN
        RAISE EXCEPTION 'BOM_NOT_FOUND: BOM version % is not in this company', p_bom_version;
    END IF;
    IF v_status <> 'DRAFT' THEN
        RAISE EXCEPTION 'BOM_NOT_DRAFT: BOM version is %, only a draft can be approved', v_status;
    END IF;
    IF v_creator IS NOT DISTINCT FROM p_user THEN
        RAISE EXCEPTION 'SAME_USER_APPROVAL: the creator of a BOM version cannot approve it';
    END IF;
    IF NOT approval_granted(p_user, v_company, 'BOM') THEN
        RAISE EXCEPTION 'APPROVAL_NOT_GRANTED: this user has no approval grant for BOM';
    END IF;

    UPDATE bom_version
       SET status = 'APPROVED', approved_by = p_user, approved_at = now()
     WHERE bom_version_id = p_bom_version;
END;
$$ LANGUAGE plpgsql;
