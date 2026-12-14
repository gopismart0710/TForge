-- 029: an administrator can change a user's display name and sign-in name. Every change is audited.
BEGIN;

INSERT INTO permission (code, module, action) VALUES ('USER.EDIT', 'ADMIN', 'EDIT')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id)
SELECT r.role_id, p.permission_id FROM role r JOIN permission p ON TRUE
 WHERE r.code = 'ADMIN' AND p.code = 'USER.EDIT'
ON CONFLICT DO NOTHING;

-- Users were not audited before this migration; from here on, creations and changes are recorded.
CREATE TRIGGER audit_app_user AFTER INSERT OR UPDATE ON app_user
    FOR EACH ROW EXECUTE FUNCTION audit_row('user_id');

COMMIT;
