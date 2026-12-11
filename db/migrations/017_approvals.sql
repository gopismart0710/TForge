-- TForge migration 017: role-based approval for BOMs (and the permissions for the documents still to come).
-- Rules:
--   * An approval needs the approver's role to hold <DOC>.APPROVE in the approver's own company.
--   * The person who created a document cannot approve it (segregation of duties).
--   * Only a DRAFT BOM version can be approved. An approved version is frozen: the only change allowed is to
--     retire it (status INACTIVE).
BEGIN;

INSERT INTO permission (code, module, action) VALUES
    ('BOM.VIEW',               'MASTERS',  'VIEW'),
    ('BOM.CREATE',             'MASTERS',  'CREATE'),
    ('BOM.EDIT',               'MASTERS',  'EDIT'),
    ('BOM.APPROVE',            'APPROVAL', 'APPROVE'),
    ('PO.APPROVE',             'APPROVAL', 'APPROVE'),
    ('INVOICE.APPROVE',        'APPROVAL', 'APPROVE'),
    ('INVOICE_RETURN.APPROVE', 'APPROVAL', 'APPROVE'),
    ('VENDOR_ISSUE.APPROVE',   'APPROVAL', 'APPROVE')
ON CONFLICT (code) DO NOTHING;

-- Approved BOM versions: only retirement is allowed.
CREATE OR REPLACE FUNCTION forbid_approved_bom_change() RETURNS trigger AS $$
BEGIN
    IF OLD.status = 'APPROVED' THEN
        IF TG_OP = 'DELETE' THEN
            RAISE EXCEPTION 'approved BOM version % cannot be changed', OLD.bom_version_id;
        END IF;
        IF NOT (NEW.status = 'INACTIVE' AND (to_jsonb(NEW) - 'status') = (to_jsonb(OLD) - 'status')) THEN
            RAISE EXCEPTION 'approved BOM version % cannot be changed', OLD.bom_version_id;
        END IF;
    END IF;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Approves a DRAFT BOM version. The caller (API) checks BOM.APPROVE; this function checks the rest.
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

    UPDATE bom_version
       SET status = 'APPROVED', approved_by = p_user, approved_at = now()
     WHERE bom_version_id = p_bom_version;
END;
$$ LANGUAGE plpgsql;

COMMIT;
