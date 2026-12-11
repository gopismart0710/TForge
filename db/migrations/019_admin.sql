-- TForge migration 019: company settings and document numbering administration.
BEGIN;

INSERT INTO permission (code, module, action) VALUES
    ('COMPANY.VIEW',    'ADMIN', 'VIEW'),
    ('COMPANY.EDIT',    'ADMIN', 'EDIT'),
    ('NUMBERING.VIEW',  'ADMIN', 'VIEW'),
    ('NUMBERING.EDIT',  'ADMIN', 'EDIT')
ON CONFLICT (code) DO NOTHING;

-- A document number that has been issued can never be issued again: the next value only moves forward.
CREATE OR REPLACE FUNCTION guard_document_sequence() RETURNS trigger AS $$
BEGIN
    IF NEW.next_value < OLD.next_value THEN
        RAISE EXCEPTION 'NUMBER_RESET: the next number for % cannot go back from % to %',
            OLD.doc_type, OLD.next_value, NEW.next_value;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER document_sequence_forward BEFORE UPDATE ON document_sequence
    FOR EACH ROW EXECUTE FUNCTION guard_document_sequence();

-- Audit for numbering changes. The table has a composite key, so the entity id is a stable hash of that key.
CREATE OR REPLACE FUNCTION audit_document_sequence() RETURNS trigger AS $$
DECLARE
    v_row     jsonb;
    v_action  text;
    v_user    uuid;
    v_reason  text;
BEGIN
    IF TG_OP = 'INSERT' THEN
        v_row := to_jsonb(NEW); v_action := 'CREATE';
    ELSE
        v_row := to_jsonb(NEW); v_action := 'UPDATE';
    END IF;
    BEGIN
        v_user := NULLIF(current_setting('app.user_id', true), '')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
        v_user := NULL;
    END;
    v_reason := NULLIF(current_setting('app.reason', true), '');
    INSERT INTO audit_log (company_id, user_id, action, entity_type, entity_id, before_json, after_json, reason)
    VALUES (
        (v_row ->> 'company_id')::uuid, v_user, v_action, 'document_sequence',
        md5((v_row ->> 'company_id') || ':' || (v_row ->> 'plant_id') || ':' || (v_row ->> 'fy_id') || ':' || (v_row ->> 'doc_type'))::uuid,
        CASE WHEN TG_OP = 'UPDATE' THEN to_jsonb(OLD) END,
        to_jsonb(NEW), v_reason
    );
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER audit_document_sequence AFTER INSERT OR UPDATE ON document_sequence
    FOR EACH ROW EXECUTE FUNCTION audit_document_sequence();

COMMIT;

-- The costing method error now carries a code, so the API can explain it. (Same rule as migration 008.)
CREATE OR REPLACE FUNCTION guard_valuation_method() RETURNS trigger AS $$
BEGIN
    IF NEW.valuation_method IS DISTINCT FROM OLD.valuation_method
       AND EXISTS (SELECT 1 FROM stock_ledger WHERE company_id = OLD.company_id) THEN
        RAISE EXCEPTION 'COSTING_LOCKED: valuation method cannot change after stock movements have been posted'
            USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
