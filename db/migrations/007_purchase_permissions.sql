-- TForge migration 007: permissions for inspection posting and purchase returns
BEGIN;
INSERT INTO permission (code, module, action) VALUES
    ('INSPECTION.CREATE',     'QUALITY',  'CREATE'),
    ('INSPECTION.POST',       'QUALITY',  'POST'),
    ('PURCHASE_RETURN.VIEW',  'PURCHASE', 'VIEW'),
    ('PURCHASE_RETURN.CREATE','PURCHASE', 'CREATE')
ON CONFLICT (code) DO NOTHING;
COMMIT;
