-- Owner-type roles (any role holding ADMIN.MANAGE) get every permission that exists. Permissions added after a
-- company was created (for example USER.RESET_PASSWORD, OPERATION.*) were not reaching the owner role.
-- Other roles are not changed.
INSERT INTO role_permission (role_id, permission_id)
SELECT DISTINCT r.role_id, p.permission_id
  FROM role r
  JOIN role_permission rp0 ON rp0.role_id = r.role_id
  JOIN permission pa ON pa.permission_id = rp0.permission_id AND pa.code = 'ADMIN.MANAGE'
  CROSS JOIN permission p
ON CONFLICT (role_id, permission_id) DO NOTHING;
