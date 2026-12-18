-- Blanket orders: a customer order with a confirmed rate and no committed quantity. Quantity is released
-- when required; each release adds to the line, and the line then follows the normal path (planning,
-- allocation, production, dispatch and invoice).
ALTER TABLE sales_order DROP CONSTRAINT sales_order_order_type_check;
ALTER TABLE sales_order ADD CONSTRAINT sales_order_order_type_check CHECK (order_type IN ('REGULAR','JOB','SAMPLE','BLANKET'));

ALTER TABLE sales_order_line DROP CONSTRAINT sales_order_line_ordered_qty_check;
ALTER TABLE sales_order_line ADD CONSTRAINT sales_order_line_ordered_qty_check CHECK (ordered_qty >= 0);

CREATE TABLE sales_order_release (
    release_id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id           uuid NOT NULL REFERENCES company(company_id),
    sales_order_line_id  uuid NOT NULL REFERENCES sales_order_line(sales_order_line_id),
    qty                  numeric(18,3) NOT NULL CHECK (qty > 0),
    released_on          date NOT NULL DEFAULT current_date,
    released_by          uuid REFERENCES app_user(user_id),
    created_at           timestamptz NOT NULL DEFAULT now()
);
