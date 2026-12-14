-- 032: administrators may delete a supplier that has no transactions (SUPPLIER.DELETE).
BEGIN;

INSERT INTO permission (code, module, action) VALUES ('SUPPLIER.DELETE', 'MASTERS', 'DELETE')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id)
SELECT r.role_id, p.permission_id FROM role r JOIN permission p ON TRUE
 WHERE r.code = 'ADMIN' AND p.code = 'SUPPLIER.DELETE'
ON CONFLICT DO NOTHING;

COMMIT;
