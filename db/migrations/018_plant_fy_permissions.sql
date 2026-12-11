-- TForge migration 018: permissions for plants and financial years (admin screens).
BEGIN;
INSERT INTO permission (code, module, action) VALUES
    ('PLANT.VIEW', 'ADMIN', 'VIEW'), ('PLANT.CREATE', 'ADMIN', 'CREATE'), ('PLANT.EDIT', 'ADMIN', 'EDIT'),
    ('FY.VIEW',    'ADMIN', 'VIEW'), ('FY.CREATE',    'ADMIN', 'CREATE'), ('FY.EDIT',    'ADMIN', 'EDIT')
ON CONFLICT (code) DO NOTHING;
COMMIT;
