-- TForge migration 015: edit permissions for masters (customers already had CUSTOMER.EDIT in 004).
BEGIN;
INSERT INTO permission (code, module, action) VALUES
    ('SUPPLIER.EDIT',  'MASTERS', 'EDIT'),
    ('UOM.EDIT',       'MASTERS', 'EDIT'),
    ('WAREHOUSE.EDIT', 'MASTERS', 'EDIT'),
    ('ITEM.EDIT',      'MASTERS', 'EDIT')
ON CONFLICT (code) DO NOTHING;
COMMIT;
