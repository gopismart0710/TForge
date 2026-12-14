-- 034: routing, first part. Named operations (cutting, crimping, assembly ...) and the operation each BOM line belongs to.
BEGIN;

CREATE TABLE operation (
    operation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id   uuid NOT NULL REFERENCES company(company_id),
    code         text NOT NULL,
    name         text NOT NULL,
    is_active    boolean NOT NULL DEFAULT true,
    UNIQUE (company_id, code)
);

CREATE TRIGGER audit_operation AFTER INSERT OR UPDATE OR DELETE ON operation
    FOR EACH ROW EXECUTE FUNCTION audit_row('operation_id');

INSERT INTO permission (code, module, action) VALUES
    ('OPERATION.VIEW',   'MASTERS', 'VIEW'),
    ('OPERATION.CREATE', 'MASTERS', 'CREATE'),
    ('OPERATION.EDIT',   'MASTERS', 'EDIT')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permission (role_id, permission_id)
SELECT r.role_id, p.permission_id FROM role r JOIN permission p ON TRUE
 WHERE r.code = 'ADMIN' AND p.code IN ('OPERATION.VIEW', 'OPERATION.CREATE', 'OPERATION.EDIT')
ON CONFLICT DO NOTHING;

-- The column already exists as a placeholder (001). Now it points at a real operation.
ALTER TABLE bom_component
    ADD CONSTRAINT bom_component_operation_fk FOREIGN KEY (operation_id) REFERENCES operation(operation_id);

COMMIT;
