-- Stage 9: approval matrix, set per section. Each section (stock adjustments, stock transfers, stock counts)
-- can switch approval on, set the value above which it applies, and set how many different approvers sign.
-- Approvers are the users granted that section in approval_grant. Off by default, so nothing changes until set.
BEGIN;

CREATE TABLE approval_setting (
    company_id      uuid NOT NULL REFERENCES company(company_id),
    section         text NOT NULL CHECK (section IN ('STOCK_ADJUSTMENT', 'STOCK_TRANSFER', 'STOCK_COUNT')),
    enabled         boolean NOT NULL DEFAULT false,
    threshold_value numeric(18,2) NOT NULL DEFAULT 0 CHECK (threshold_value >= 0),
    levels          integer NOT NULL DEFAULT 1 CHECK (levels BETWEEN 1 AND 2),
    updated_by      uuid REFERENCES app_user(user_id),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (company_id, section)
);

-- One row per approver signature on a document. Each level needs a different approver.
CREATE TABLE approval_record (
    record_id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    section         text NOT NULL,
    doc_id          uuid NOT NULL,
    level           integer NOT NULL CHECK (level >= 1),
    approver_id    uuid NOT NULL REFERENCES app_user(user_id),
    approved_at     timestamptz NOT NULL DEFAULT now(),
    UNIQUE (section, doc_id, level),
    UNIQUE (section, doc_id, approver_id)
);

COMMIT;
