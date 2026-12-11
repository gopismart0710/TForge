-- TForge migration 005: master data permissions and API idempotency (rule R4 at the API level)

BEGIN;

INSERT INTO permission (code, module, action) VALUES
    ('SUPPLIER.VIEW',  'MASTERS', 'VIEW'),
    ('SUPPLIER.CREATE','MASTERS', 'CREATE'),
    ('UOM.VIEW',       'MASTERS', 'VIEW'),
    ('UOM.CREATE',     'MASTERS', 'CREATE'),
    ('WAREHOUSE.VIEW', 'MASTERS', 'VIEW'),
    ('WAREHOUSE.CREATE','MASTERS','CREATE'),
    ('ITEM.VIEW',      'MASTERS', 'VIEW'),
    ('ITEM.CREATE',    'MASTERS', 'CREATE')
ON CONFLICT (code) DO NOTHING;

-- Stores the outcome of each create request, so a retried request returns the same answer
-- and never creates a second record. Written in the same transaction as the create.
CREATE TABLE api_idempotency (
    company_id    uuid NOT NULL REFERENCES company(company_id),
    user_id       uuid NOT NULL REFERENCES app_user(user_id),
    idem_key      text NOT NULL,
    request_hash  text NOT NULL,
    status_code   integer,
    response      jsonb,
    created_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (company_id, user_id, idem_key)
);

COMMIT;
