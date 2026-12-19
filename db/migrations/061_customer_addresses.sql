-- Customer master (point 3): main address, and any number of bill-to and ship-to addresses. Sales orders pick one of each.
ALTER TABLE customer ADD COLUMN address_line1 text;
ALTER TABLE customer ADD COLUMN address_line2 text;
ALTER TABLE customer ADD COLUMN city text;
ALTER TABLE customer ADD COLUMN pincode text;

CREATE TABLE customer_address (
    address_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id   uuid NOT NULL REFERENCES company(company_id),
    customer_id  uuid NOT NULL REFERENCES customer(customer_id),
    kind         text NOT NULL CHECK (kind IN ('BILL_TO', 'SHIP_TO')),
    label        text NOT NULL,
    line1        text NOT NULL,
    line2        text,
    city         text,
    state_code   text,
    pincode      text,
    gstin        text,
    is_default   boolean NOT NULL DEFAULT false,
    is_active    boolean NOT NULL DEFAULT true,
    created_at   timestamptz NOT NULL DEFAULT now(),
    updated_at   timestamptz NOT NULL DEFAULT now()
);
-- one default bill-to and one default ship-to per customer
CREATE UNIQUE INDEX customer_address_one_default ON customer_address (customer_id, kind) WHERE is_default;
CREATE INDEX customer_address_customer_idx ON customer_address (customer_id);
CREATE TRIGGER audit_customer_address AFTER INSERT OR UPDATE OR DELETE ON customer_address
    FOR EACH ROW EXECUTE FUNCTION audit_row('address_id');

ALTER TABLE sales_order ADD COLUMN bill_to_address_id uuid REFERENCES customer_address(address_id);
ALTER TABLE sales_order ADD COLUMN ship_to_address_id uuid REFERENCES customer_address(address_id);
