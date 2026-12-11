-- TForge migration 003: audit trail (rule R12, C8)
-- Every create, change and delete on masters and documents writes one audit_log row
-- in the same transaction as the change. The acting user and a reason come from
-- session settings that the application sets per transaction:
--   SET LOCAL app.user_id = '<uuid>';
--   SET LOCAL app.reason  = 'optional reason text';

BEGIN;

CREATE OR REPLACE FUNCTION audit_row() RETURNS trigger AS $$
DECLARE
    v_pk_col   text := TG_ARGV[0];          -- primary key column name, passed per table
    v_user     uuid;
    v_reason   text;
    v_row      jsonb;
    v_entity   uuid;
    v_company  uuid;
    v_action   text;
BEGIN
    IF TG_OP = 'INSERT' THEN
        v_row := to_jsonb(NEW); v_action := 'CREATE';
    ELSIF TG_OP = 'UPDATE' THEN
        v_row := to_jsonb(NEW); v_action := 'UPDATE';
    ELSE
        v_row := to_jsonb(OLD); v_action := 'DELETE';
    END IF;

    v_entity  := (v_row ->> v_pk_col)::uuid;
    v_company := (v_row ->> 'company_id')::uuid;

    -- Acting user: the application must set this for every write. Unset means no user is recorded,
    -- and the audit row says so explicitly through a null user_id.
    BEGIN
        v_user := NULLIF(current_setting('app.user_id', true), '')::uuid;
    EXCEPTION WHEN invalid_text_representation THEN
        v_user := NULL;
    END;
    v_reason := NULLIF(current_setting('app.reason', true), '');

    INSERT INTO audit_log (company_id, user_id, action, entity_type, entity_id, before_json, after_json, reason)
    VALUES (
        v_company,
        v_user,
        v_action,
        TG_TABLE_NAME,
        v_entity,
        CASE WHEN TG_OP IN ('UPDATE','DELETE') THEN to_jsonb(OLD) END,
        CASE WHEN TG_OP IN ('INSERT','UPDATE') THEN to_jsonb(NEW) END,
        v_reason
    );

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Attach to masters and documents. Ledgers and logs are append-only already and are not listed.
CREATE TRIGGER audit_company          AFTER INSERT OR UPDATE OR DELETE ON company          FOR EACH ROW EXECUTE FUNCTION audit_row('company_id');
CREATE TRIGGER audit_plant            AFTER INSERT OR UPDATE OR DELETE ON plant            FOR EACH ROW EXECUTE FUNCTION audit_row('plant_id');
CREATE TRIGGER audit_financial_year   AFTER INSERT OR UPDATE OR DELETE ON financial_year   FOR EACH ROW EXECUTE FUNCTION audit_row('fy_id');
CREATE TRIGGER audit_customer         AFTER INSERT OR UPDATE OR DELETE ON customer         FOR EACH ROW EXECUTE FUNCTION audit_row('customer_id');
CREATE TRIGGER audit_supplier         AFTER INSERT OR UPDATE OR DELETE ON supplier         FOR EACH ROW EXECUTE FUNCTION audit_row('supplier_id');
CREATE TRIGGER audit_item             AFTER INSERT OR UPDATE OR DELETE ON item             FOR EACH ROW EXECUTE FUNCTION audit_row('item_id');
CREATE TRIGGER audit_uom              AFTER INSERT OR UPDATE OR DELETE ON uom              FOR EACH ROW EXECUTE FUNCTION audit_row('uom_id');
CREATE TRIGGER audit_warehouse        AFTER INSERT OR UPDATE OR DELETE ON warehouse        FOR EACH ROW EXECUTE FUNCTION audit_row('warehouse_id');
CREATE TRIGGER audit_sales_order      AFTER INSERT OR UPDATE OR DELETE ON sales_order      FOR EACH ROW EXECUTE FUNCTION audit_row('sales_order_id');
CREATE TRIGGER audit_sales_invoice    AFTER INSERT OR UPDATE OR DELETE ON sales_invoice    FOR EACH ROW EXECUTE FUNCTION audit_row('sales_invoice_id');
CREATE TRIGGER audit_production_order AFTER INSERT OR UPDATE OR DELETE ON production_order FOR EACH ROW EXECUTE FUNCTION audit_row('production_order_id');
CREATE TRIGGER audit_job_card         AFTER INSERT OR UPDATE OR DELETE ON job_card         FOR EACH ROW EXECUTE FUNCTION audit_row('job_card_id');
CREATE TRIGGER audit_inspection       AFTER INSERT OR UPDATE OR DELETE ON inspection       FOR EACH ROW EXECUTE FUNCTION audit_row('inspection_id');

COMMIT;
