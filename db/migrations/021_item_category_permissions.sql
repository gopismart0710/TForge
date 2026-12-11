-- TForge migration 021: permissions for item categories (masters).
BEGIN;
INSERT INTO permission (code, module, action) VALUES
    ('CATEGORY.VIEW',   'MASTERS', 'VIEW'),
    ('CATEGORY.CREATE', 'MASTERS', 'CREATE'),
    ('CATEGORY.EDIT',   'MASTERS', 'EDIT')
ON CONFLICT (code) DO NOTHING;
COMMIT;
