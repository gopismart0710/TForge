-- Material cost on jobs is visible only with JOB_COST.VIEW. Owner-type roles (holding ADMIN.MANAGE) get it.
INSERT INTO permission (code, module, action) VALUES ('JOB_COST.VIEW', 'PRODUCTION', 'VIEW')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id)
SELECT DISTINCT r.role_id, p.permission_id
  FROM role r
  JOIN role_permission rp0 ON rp0.role_id = r.role_id
  JOIN permission pa ON pa.permission_id = rp0.permission_id AND pa.code = 'ADMIN.MANAGE'
  CROSS JOIN permission p
 WHERE p.code = 'JOB_COST.VIEW'
ON CONFLICT (role_id, permission_id) DO NOTHING;
