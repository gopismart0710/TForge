-- 030: automatic codes for masters that are numbered by the system (suppliers: V0001, V0002, ...).
-- One counter per company and master. The counter only moves forward.
BEGIN;

CREATE TABLE master_code_counter (
    company_id  uuid NOT NULL REFERENCES company(company_id),
    table_name  text NOT NULL,
    next_value  integer NOT NULL DEFAULT 1 CHECK (next_value > 0),
    PRIMARY KEY (company_id, table_name)
);

COMMIT;
