-- Routes per finished product: an ordered list of steps. Each step has a process, a plant, the materials it uses
-- and an output item (semi-finished or finished). A planner picks a route on each production order.
BEGIN;

CREATE TABLE route_header (
    route_id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id  uuid NOT NULL REFERENCES company(company_id),
    item_id     uuid NOT NULL REFERENCES item(item_id),
    code        text NOT NULL CHECK (length(trim(code)) > 0),
    name        text NOT NULL CHECK (length(trim(name)) > 0),
    is_active   boolean NOT NULL DEFAULT true,
    created_by  uuid REFERENCES app_user(user_id),
    created_at  timestamptz NOT NULL DEFAULT now(),
    UNIQUE (company_id, item_id, code)
);

CREATE TABLE route_step (
    route_step_id  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    route_id       uuid NOT NULL REFERENCES route_header(route_id) ON DELETE CASCADE,
    step_no        integer NOT NULL CHECK (step_no > 0),
    operation_id   uuid NOT NULL REFERENCES operation(operation_id),
    plant_id       uuid NOT NULL REFERENCES plant(plant_id),
    output_item_id uuid REFERENCES item(item_id),
    UNIQUE (route_id, step_no)
);

CREATE TABLE route_step_input (
    route_step_id     uuid NOT NULL REFERENCES route_step(route_step_id) ON DELETE CASCADE,
    component_item_id uuid NOT NULL REFERENCES item(item_id),
    uom_id            uuid NOT NULL REFERENCES uom(uom_id),
    qty_per_unit      numeric(18,6) NOT NULL CHECK (qty_per_unit > 0),
    PRIMARY KEY (route_step_id, component_item_id)
);

ALTER TABLE production_order ADD COLUMN route_id uuid REFERENCES route_header(route_id);

CREATE TRIGGER audit_route_header AFTER INSERT OR UPDATE OR DELETE ON route_header
    FOR EACH ROW EXECUTE FUNCTION audit_row('route_id');

COMMIT;
