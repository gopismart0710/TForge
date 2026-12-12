-- 022: email on users (for password reset) and one-time password reset links.
-- Only a SHA-256 hash of each reset link is stored; the link itself is never kept.

ALTER TABLE app_user ADD COLUMN email text;

-- One email address per company (case-insensitive), where one is set.
CREATE UNIQUE INDEX app_user_email_uq ON app_user (company_id, lower(email)) WHERE email IS NOT NULL;

CREATE TABLE password_reset (
    token_hash      text PRIMARY KEY,
    user_id         uuid NOT NULL REFERENCES app_user(user_id),
    expires_at      timestamptz NOT NULL,
    used_at         timestamptz,
    created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX password_reset_user_idx ON password_reset (user_id);
