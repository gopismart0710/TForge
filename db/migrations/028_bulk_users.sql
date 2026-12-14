-- 028: an administrator can create user accounts in bulk (for example "User 1" to "User 15").
-- New accounts have no usable password. The administrator then issues a reset code (023), and the user sets their own password.
BEGIN;

INSERT INTO permission (code, module, action) VALUES ('USER.CREATE', 'ADMIN', 'CREATE')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id)
SELECT r.role_id, p.permission_id FROM role r JOIN permission p ON TRUE
 WHERE r.code = 'ADMIN' AND p.code = 'USER.CREATE'
ON CONFLICT DO NOTHING;

COMMIT;
