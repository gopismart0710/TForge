-- TForge migration 039: production orders and job cards created in the app.
-- A production order is taken from an approved BOM version; a job card is cut from it with its
-- material lines copied from the BOM (required = qty per unit x qty x (1 + scrap %)).
BEGIN;

INSERT INTO permission (code, module, action) VALUES ('PRODUCTION.PLAN', 'PRODUCTION', 'PLAN')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id)
SELECT r.role_id, p.permission_id FROM role r, permission p
 WHERE r.code = 'ADMIN' AND p.code = 'PRODUCTION.PLAN';

COMMIT;
