-- Order-first planning: the planner allocates finished goods stock to a customer order line. Allocated stock is held
-- for that line: dispatch to other lines cannot take it. An allocation is used up when its line is dispatched.
BEGIN;

ALTER TABLE sales_order_line
    ADD COLUMN allocated_qty numeric(18,3) NOT NULL DEFAULT 0 CHECK (allocated_qty >= 0);

COMMIT;
