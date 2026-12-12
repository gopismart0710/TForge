-- 026: delivery state on sales orders (place of supply for GST, Q15). Defaults to the customer's state.
ALTER TABLE sales_order ADD COLUMN delivery_state_code text;
UPDATE sales_order so SET delivery_state_code = c.state_code
  FROM customer c WHERE c.customer_id = so.customer_id AND so.delivery_state_code IS NULL;
