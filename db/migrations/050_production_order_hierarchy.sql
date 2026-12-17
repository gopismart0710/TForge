-- 050: production order hierarchy, short close with remark, material return requests for store confirmation,
-- financial report permission, store role permission.

INSERT INTO permission (code, module, action) VALUES
    ('REPORT.FINANCIAL', 'REPORT', 'FINANCIAL'),
    ('STORE.CONFIRM', 'STORE', 'CONFIRM'),
    ('PRODUCTION.CLOSE', 'PRODUCTION', 'CLOSE')
ON CONFLICT (code) DO NOTHING;

-- Closing details on the production order.
ALTER TABLE production_order
    ADD COLUMN IF NOT EXISTS close_reason text,
    ADD COLUMN IF NOT EXISTS close_remark text,
    ADD COLUMN IF NOT EXISTS closed_by    uuid REFERENCES app_user(user_id),
    ADD COLUMN IF NOT EXISTS closed_at    timestamptz;

-- Remark for a recorded output. Kept in its own table because production_entry is append-only.
CREATE TABLE IF NOT EXISTS production_entry_remark (
    production_entry_id uuid PRIMARY KEY REFERENCES production_entry(production_entry_id),
    remark              text NOT NULL CHECK (length(trim(remark)) > 0)
);

-- Reasons offered when a job or order is short. Admin can rename or switch them off.
CREATE TABLE IF NOT EXISTS production_remark_reason (
    reason_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id  uuid NOT NULL REFERENCES company(company_id),
    code        text NOT NULL,
    label       text NOT NULL,
    is_active   boolean NOT NULL DEFAULT true,
    UNIQUE (company_id, code)
);

INSERT INTO production_remark_reason (company_id, code, label)
SELECT c.company_id, v.code, v.label
  FROM company c
 CROSS JOIN (VALUES
    ('MATERIAL_DEFECT', 'Material defect'),
    ('MACHINE_BREAKDOWN', 'Machine breakdown'),
    ('OPERATOR_ERROR', 'Operator error'),
    ('SHORT_MATERIAL', 'Short material'),
    ('OTHER', 'Other (see remark)')) AS v(code, label)
ON CONFLICT (company_id, code) DO NOTHING;

-- Material to go back to the store after a short close. Posted only when the store confirms.
CREATE TABLE IF NOT EXISTS material_return_request (
    return_request_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id          uuid NOT NULL REFERENCES company(company_id),
    plant_id            uuid NOT NULL REFERENCES plant(plant_id),
    production_order_id uuid NOT NULL REFERENCES production_order(production_order_id),
    job_card_id         uuid NOT NULL REFERENCES job_card(job_card_id),
    status              text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'POSTED', 'REJECTED')),
    created_by          uuid REFERENCES app_user(user_id),
    created_at          timestamptz NOT NULL DEFAULT now(),
    decided_by          uuid REFERENCES app_user(user_id),
    decided_at          timestamptz,
    decision_remark     text
);

CREATE TABLE IF NOT EXISTS material_return_line (
    return_line_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    return_request_id    uuid NOT NULL REFERENCES material_return_request(return_request_id) ON DELETE CASCADE,
    job_card_material_id uuid NOT NULL REFERENCES job_card_material(job_card_material_id),
    item_id              uuid NOT NULL REFERENCES item(item_id),
    qty                  numeric(18,3) NOT NULL CHECK (qty > 0)
);

CREATE INDEX IF NOT EXISTS material_return_request_order_idx ON material_return_request (production_order_id);

CREATE TRIGGER audit_material_return_request AFTER INSERT OR UPDATE OR DELETE ON material_return_request
    FOR EACH ROW EXECUTE FUNCTION audit_row('return_request_id');
