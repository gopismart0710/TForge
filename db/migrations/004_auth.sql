-- TForge migration 004: sessions and permission checks (rules R13, Stage 0 file 04)

BEGIN;

-- Sessions: only a hash of the token is stored, never the token itself.
CREATE TABLE app_session (
    session_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id      uuid NOT NULL REFERENCES app_user(user_id),
    company_id   uuid NOT NULL REFERENCES company(company_id),
    token_hash   text NOT NULL UNIQUE,
    created_at   timestamptz NOT NULL DEFAULT now(),
    expires_at   timestamptz NOT NULL,
    revoked_at   timestamptz,
    CHECK (expires_at > created_at)
);

-- Permission codes used by the API. Module and action follow the Stage 0 matrix (file 04).
INSERT INTO permission (code, module, action) VALUES
    ('CUSTOMER.VIEW',      'MASTERS', 'VIEW'),
    ('CUSTOMER.CREATE',    'MASTERS', 'CREATE'),
    ('CUSTOMER.EDIT',      'MASTERS', 'EDIT'),
    ('SALES_ORDER.VIEW',   'SALES',   'VIEW'),
    ('SALES_ORDER.CREATE', 'SALES',   'CREATE'),
    ('SALES_ORDER.APPROVE','SALES',   'APPROVE'),
    ('STOCK.ADJUST',       'INVENTORY', 'ADJUST'),
    ('PRICE.CHANGE',       'MASTERS', 'PRICE'),
    ('ADMIN.MANAGE',       'ADMIN',   'MANAGE'),
    ('AUDIT.VIEW',         'ADMIN',   'VIEW')
ON CONFLICT (code) DO NOTHING;

-- True when the user is active and holds the permission through a role in the user's own company.
CREATE OR REPLACE FUNCTION user_has_permission(p_user uuid, p_perm text) RETURNS boolean AS $$
    SELECT EXISTS (
        SELECT 1
          FROM app_user u
          JOIN user_role_plant urp ON urp.user_id = u.user_id
          JOIN role r              ON r.role_id = urp.role_id AND r.company_id = u.company_id
          JOIN role_permission rp  ON rp.role_id = r.role_id
          JOIN permission p        ON p.permission_id = rp.permission_id
         WHERE u.user_id = p_user
           AND u.is_active
           AND p.code = p_perm
    );
$$ LANGUAGE sql STABLE;

COMMIT;
