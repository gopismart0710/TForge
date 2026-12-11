-- TForge migration 020: audit trail for BOM components (rule R12). Components are added and removed through
-- the API only while the version is a DRAFT (bom_component_locked, migration 001). Each change is logged here.
BEGIN;

CREATE OR REPLACE FUNCTION audit_bom_component() RETURNS trigger AS $$
DECLARE
    v_row      jsonb;
    v_action   text;
    v_company  uuid;
    v_user     uuid;
    v_reason   text;
BEGIN
    IF TG_OP = 'INSERT' THEN
        v_row := to_jsonb(NEW); v_action := 'CREATE';
    ELSE
        v_row := to_jsonb(OLD); v_action := 'DELETE';
    END IF;

    SELECT bh.company_id INTO STRICT v_company
      FROM bom_version bv JOIN bom_header bh USING (bom_id)
     WHERE bv.bom_version_id = (v_row ->> 'bom_version_id')::uuid;

    BEGIN
        v_user := NULLIF(current_setting('app.user_id', true), '')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
        v_user := NULL;
    END;
    v_reason := NULLIF(current_setting('app.reason', true), '');

    INSERT INTO audit_log (company_id, user_id, action, entity_type, entity_id, before_json, after_json, reason)
    VALUES (
        v_company, v_user, v_action, 'bom_component', (v_row ->> 'bom_component_id')::uuid,
        CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) END,
        CASE WHEN TG_OP = 'INSERT' THEN to_jsonb(NEW) END,
        v_reason
    );

    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_bom_component AFTER INSERT OR DELETE ON bom_component
    FOR EACH ROW EXECUTE FUNCTION audit_bom_component();

COMMIT;
