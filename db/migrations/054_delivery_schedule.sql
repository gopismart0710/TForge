-- Delivery schedule on a customer order line: the line's quantity is split into dated slots (for example
-- 15,000 units as 2,500 on each date). The planner raises production orders against a slot.
CREATE TABLE sales_order_schedule (
    schedule_id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id           uuid NOT NULL REFERENCES company(company_id),
    sales_order_line_id  uuid NOT NULL REFERENCES sales_order_line(sales_order_line_id),
    seq_no               integer NOT NULL CHECK (seq_no > 0),
    due_date             date NOT NULL,
    qty                  numeric(18,3) NOT NULL CHECK (qty > 0),
    UNIQUE (sales_order_line_id, seq_no)
);

ALTER TABLE production_order ADD COLUMN schedule_id uuid REFERENCES sales_order_schedule(schedule_id);
CREATE INDEX production_order_schedule_idx ON production_order (schedule_id);
