-- Material to the shop floor is issued by stores, against material requests raised on a job card.
-- A request goes through the approval matrix (section MATERIAL_REQUEST); once approved, the store keeper issues it.
ALTER TABLE approval_setting DROP CONSTRAINT approval_setting_section_check;
ALTER TABLE approval_setting ADD CONSTRAINT approval_setting_section_check
    CHECK (section IN ('STOCK_ADJUSTMENT', 'STOCK_TRANSFER', 'STOCK_COUNT', 'MATERIAL_REQUEST'));

ALTER TABLE approval_grant DROP CONSTRAINT approval_grant_approval_type_check;
ALTER TABLE approval_grant ADD CONSTRAINT approval_grant_approval_type_check CHECK (approval_type IN (
    'PURCHASE_ORDER', 'BOM', 'INVOICE', 'INVOICE_RETURN', 'VENDOR_ISSUE', 'CREDIT_OVERRIDE',
    'STOCK_ADJUSTMENT', 'STOCK_TRANSFER', 'STOCK_COUNT', 'MATERIAL_REQUEST'));

-- Every company starts with material requests approved through the matrix, threshold 0 (all requests).
INSERT INTO approval_setting (company_id, section, enabled, threshold_value, levels)
SELECT company_id, 'MATERIAL_REQUEST', true, 0, 1 FROM company
ON CONFLICT (company_id, section) DO NOTHING;

CREATE TABLE material_request (
    request_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id   uuid NOT NULL REFERENCES company(company_id),
    plant_id     uuid NOT NULL REFERENCES plant(plant_id),
    fy_id        uuid NOT NULL REFERENCES financial_year(fy_id),
    job_card_id  uuid NOT NULL REFERENCES job_card(job_card_id),
    item_id      uuid NOT NULL REFERENCES item(item_id),
    doc_number   text NOT NULL,
    qty          numeric(18,3) NOT NULL CHECK (qty > 0),
    issued_qty   numeric(18,3) NOT NULL DEFAULT 0 CHECK (issued_qty >= 0 AND issued_qty <= qty),
    status       text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED', 'APPROVED', 'REJECTED', 'COMPLETE')),
    reason       text,
    created_by   uuid REFERENCES app_user(user_id),
    created_at   timestamptz NOT NULL DEFAULT now(),
    decided_by   uuid REFERENCES app_user(user_id),
    decided_at   timestamptz,
    UNIQUE (company_id, doc_number)
);
CREATE INDEX material_request_job_idx ON material_request (job_card_id);
CREATE TRIGGER audit_material_request AFTER INSERT OR UPDATE OR DELETE ON material_request
    FOR EACH ROW EXECUTE FUNCTION audit_row('request_id');

-- Store issue right. Granted to store-keeper roles (those with STORE.CONFIRM) and to owner-type roles.
INSERT INTO permission (code, module, action) VALUES ('STORE.ISSUE', 'STORE', 'ISSUE')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id)
SELECT DISTINCT r.role_id, p.permission_id
  FROM role r
  JOIN role_permission rp0 ON rp0.role_id = r.role_id
  JOIN permission pa ON pa.permission_id = rp0.permission_id AND pa.code IN ('STORE.CONFIRM', 'ADMIN.MANAGE')
  CROSS JOIN permission p
 WHERE p.code = 'STORE.ISSUE'
ON CONFLICT (role_id, permission_id) DO NOTHING;
