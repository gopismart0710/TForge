-- Production planning: each production order is either against a customer order line or for reserve stock,
-- has a due date, and each finished product can have a reserve target kept in finished goods stock.
BEGIN;

ALTER TABLE production_order
    ADD COLUMN source_type text NOT NULL DEFAULT 'RESERVE' CHECK (source_type IN ('SALES','RESERVE')),
    ADD COLUMN due_date date,
    ADD CONSTRAINT production_order_source_line CHECK (source_type = 'RESERVE' OR sales_order_line_id IS NOT NULL);

CREATE TABLE production_reserve_target (
    company_id  uuid NOT NULL REFERENCES company(company_id),
    item_id     uuid NOT NULL REFERENCES item(item_id),
    target_qty  numeric(18,3) NOT NULL CHECK (target_qty >= 0),
    updated_by  uuid REFERENCES app_user(user_id),
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (company_id, item_id)
);

COMMIT;
