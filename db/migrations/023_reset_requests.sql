-- 023: password reset by admin-issued code.
-- A user asks for a reset; an administrator with USER.RESET_PASSWORD generates a six-digit code for that
-- one request and reads it to the person. The code works only for that user, once, for 15 minutes,
-- and locks after 5 wrong attempts. The table stores a hash of the code, never the code.
-- Replaces the email-link table from 022 (never released to a server).

DROP TABLE IF EXISTS password_reset;

CREATE TABLE password_reset (
    reset_id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id           uuid NOT NULL REFERENCES app_user(user_id),
    status            text NOT NULL CHECK (status IN ('REQUESTED', 'CODE_ISSUED', 'USED', 'CANCELLED')),
    requested_at      timestamptz NOT NULL DEFAULT now(),
    code_hash         text,
    code_expires_at   timestamptz,
    attempts          integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    issued_by         uuid REFERENCES app_user(user_id),
    issued_at         timestamptz,
    used_at           timestamptz
);

-- A user has at most one open request at a time.
CREATE UNIQUE INDEX password_reset_open_uq ON password_reset (user_id)
    WHERE status IN ('REQUESTED', 'CODE_ISSUED');

INSERT INTO permission (code, module, action) VALUES
    ('USER.RESET_PASSWORD', 'ADMIN', 'RESET_PASSWORD')
ON CONFLICT (code) DO NOTHING;

-- Existing ADMIN roles get the new permission straight away; roles created later get it from create-company.
INSERT INTO role_permission (role_id, permission_id)
SELECT r.role_id, p.permission_id
  FROM role r CROSS JOIN permission p
 WHERE r.code = 'ADMIN' AND p.code = 'USER.RESET_PASSWORD'
   AND NOT EXISTS (SELECT 1 FROM role_permission rp WHERE rp.role_id = r.role_id AND rp.permission_id = p.permission_id);
