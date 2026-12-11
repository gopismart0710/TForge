-- TForge migration 014: audit trail for BOM versions (rule R12).
-- bom_version has no company_id column, so the company is looked up through bom_header.
BEGIN;

CREATE OR REPLACE FUNCTION audit_bom_version() RETURNS trigger AS $$
DECLARE
    v_row      jsonb;
    v_action   text;
    v_company  uuid;
    v_user     uuid;
    v_reason   text;
BEGIN
    IF TG_OP = 'INSERT' THEN
        v_row := to_jsonb(NEW); v_action := 'CREATE';
    ELSIF TG_OP = 'UPDATE' THEN
        v_row := to_jsonb(NEW); v_action := 'UPDATE';
    ELSE
        v_row := to_jsonb(OLD); v_action := 'DELETE';
    END IF;

    SELECT company_id INTO STRICT v_company
      FROM bom_header WHERE bom_id = (v_row ->> 'bom_id')::uuid;

    BEGIN
        v_user := NULLIF(current_setting('app.user_id', true), '')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
        v_user := NULL;
    END;
    v_reason := NULLIF(current_setting('app.reason', true), '');

    INSERT INTO audit_log (company_id, user_id, action, entity_type, entity_id, before_json, after_json, reason)
    VALUES (
        v_company, v_user, v_action, 'bom_version',
        (v_row ->> 'bom_version_id')::uuid,
        CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) END,
        CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW) END,
        v_reason
    );

    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_bom_version AFTER INSERT OR UPDATE OR DELETE ON bom_version
    FOR EACH ROW EXECUTE FUNCTION audit_bom_version();

COMMIT;
