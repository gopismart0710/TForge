-- Production orders wait in SUBMITTED until an approver approves them through the approval matrix (section PRODUCTION_ORDER).
ALTER TABLE approval_setting DROP CONSTRAINT approval_setting_section_check;
ALTER TABLE approval_setting ADD CONSTRAINT approval_setting_section_check
    CHECK (section IN ('STOCK_ADJUSTMENT', 'STOCK_TRANSFER', 'STOCK_COUNT', 'MATERIAL_REQUEST', 'PRODUCTION_ORDER'));

ALTER TABLE approval_grant DROP CONSTRAINT approval_grant_approval_type_check;
ALTER TABLE approval_grant ADD CONSTRAINT approval_grant_approval_type_check CHECK (approval_type IN (
    'PURCHASE_ORDER', 'BOM', 'INVOICE', 'INVOICE_RETURN', 'VENDOR_ISSUE', 'CREDIT_OVERRIDE',
    'STOCK_ADJUSTMENT', 'STOCK_TRANSFER', 'STOCK_COUNT', 'MATERIAL_REQUEST', 'PRODUCTION_ORDER'));

INSERT INTO approval_setting (company_id, section, enabled, threshold_value, levels)
SELECT company_id, 'PRODUCTION_ORDER', true, 0, 1 FROM company
ON CONFLICT (company_id, section) DO NOTHING;
