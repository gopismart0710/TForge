-- TForge - core database schema (Stage 0 draft, PostgreSQL 16)
-- Covers: organisation, numbering, masters, BOM, sales, stock ledger,
-- production, quality, outbox and audit. Remaining entities in the spec
-- are added per stage using the same conventions.
--
-- Conventions
--   * Primary keys: uuid. Human document numbers are separate columns.
--   * Money: NUMERIC(18,2). Rates: NUMERIC(18,4). Quantities: NUMERIC(18,3).
--     No floating-point types anywhere.
--   * Every transactional table: company_id, plant_id where applicable,
--     status, created_by, created_at, updated_by, updated_at, version.
--   * Posted rows are immutable (see triggers at the end).
--   * Assumptions marked [Qn] are open questions; see 02-gap-analysis.md.

BEGIN;

-- ============================================================
-- 1. Organisation and security
-- ============================================================

CREATE TABLE company (
    company_id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    code            text NOT NULL UNIQUE,
    name            text NOT NULL,
    gstin           text,
    pan             text,
    state_code      text NOT NULL,
    rounding_mode   text NOT NULL DEFAULT 'PAISE' CHECK (rounding_mode IN ('PAISE','RUPEE')),  -- [Q16]
    valuation_method text NOT NULL DEFAULT 'FIFO' CHECK (valuation_method IN ('FIFO','WEIGHTED_AVG')), -- [Q7 questionnaire]
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    version         integer NOT NULL DEFAULT 1
);

CREATE TABLE plant (
    plant_id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    code            text NOT NULL,
    name            text NOT NULL,
    address         text,
    state_code      text NOT NULL,                       -- place of supply for GST [Q15]
    is_active       boolean NOT NULL DEFAULT true,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    version         integer NOT NULL DEFAULT 1,
    UNIQUE (company_id, code)
);

CREATE TABLE financial_year (
    fy_id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    code            text NOT NULL,                       -- e.g. 2026-27
    start_date      date NOT NULL,
    end_date        date NOT NULL,
    status          text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')),
    UNIQUE (company_id, code),
    CHECK (end_date > start_date)
);

CREATE TABLE app_user (
    user_id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    username        text NOT NULL,
    display_name    text NOT NULL,
    password_hash   text NOT NULL,
    is_active       boolean NOT NULL DEFAULT true,
    created_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (company_id, username)
);

CREATE TABLE role (
    role_id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    code            text NOT NULL,                       -- e.g. STORES_MANAGER
    name            text NOT NULL,
    UNIQUE (company_id, code)
);

CREATE TABLE permission (
    permission_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    code            text NOT NULL UNIQUE,                -- e.g. SALES_ORDER.APPROVE
    module          text NOT NULL,
    action          text NOT NULL
);

CREATE TABLE role_permission (
    role_id         uuid NOT NULL REFERENCES role(role_id),
    permission_id   uuid NOT NULL REFERENCES permission(permission_id),
    PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE user_role_plant (
    user_id         uuid NOT NULL REFERENCES app_user(user_id),
    role_id         uuid NOT NULL REFERENCES role(role_id),
    plant_id        uuid NOT NULL REFERENCES plant(plant_id),
    PRIMARY KEY (user_id, role_id, plant_id)
);

-- ============================================================
-- 2. Document numbering
-- ============================================================

CREATE TABLE document_sequence (
    company_id      uuid NOT NULL REFERENCES company(company_id),
    plant_id        uuid NOT NULL REFERENCES plant(plant_id),
    fy_id           uuid NOT NULL REFERENCES financial_year(fy_id),
    doc_type        text NOT NULL,                       -- SO, SI, PO, JC, ...
    prefix          text NOT NULL,
    next_value      bigint NOT NULL DEFAULT 1 CHECK (next_value > 0),
    PRIMARY KEY (company_id, plant_id, fy_id, doc_type)
);

-- ============================================================
-- 3. Units and items
-- ============================================================

CREATE TABLE uom (
    uom_id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    code            text NOT NULL,                       -- NOS, MTRS, KGS
    decimals        smallint NOT NULL DEFAULT 3 CHECK (decimals BETWEEN 0 AND 6),
    rounding_rule   text NOT NULL DEFAULT 'NONE' CHECK (rounding_rule IN ('NONE','UP','NEAREST')),  -- [Q4]
    UNIQUE (company_id, code)
);

CREATE TABLE uom_conversion (
    company_id      uuid NOT NULL REFERENCES company(company_id),
    from_uom_id     uuid NOT NULL REFERENCES uom(uom_id),
    to_uom_id       uuid NOT NULL REFERENCES uom(uom_id),
    factor          numeric(18,6) NOT NULL CHECK (factor > 0),  -- 1 from = factor to
    PRIMARY KEY (company_id, from_uom_id, to_uom_id),
    CHECK (from_uom_id <> to_uom_id)
);

CREATE TABLE item_category (
    category_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    code            text NOT NULL,
    name            text NOT NULL,
    item_class      text NOT NULL CHECK (item_class IN ('RAW','SEMI_FINISHED','FINISHED','CONSUMABLE','TOOL','PACKING','SERVICE','SCRAP')),
    UNIQUE (company_id, code)
);

CREATE TABLE item (
    item_id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    code            text NOT NULL,
    description     text NOT NULL,
    category_id     uuid NOT NULL REFERENCES item_category(category_id),
    base_uom_id     uuid NOT NULL REFERENCES uom(uom_id),
    hsn_code        text,
    customer_part_no text,
    drawing_no      text,
    inspection_required boolean NOT NULL DEFAULT false,
    batch_tracked  boolean NOT NULL DEFAULT false,
    serial_tracked boolean NOT NULL DEFAULT false,
    safety_stock    numeric(18,3) NOT NULL DEFAULT 0 CHECK (safety_stock >= 0),
    reorder_level   numeric(18,3) NOT NULL DEFAULT 0 CHECK (reorder_level >= 0),
    max_stock       numeric(18,3),
    is_active       boolean NOT NULL DEFAULT true,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    version         integer NOT NULL DEFAULT 1,
    UNIQUE (company_id, code)
);

CREATE TABLE warehouse (
    warehouse_id    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    plant_id        uuid NOT NULL REFERENCES plant(plant_id),
    code            text NOT NULL,
    kind            text NOT NULL CHECK (kind IN ('RAW','PRODUCTION','WIP','FINISHED','REJECTED','SCRAP','VENDOR')),
    name            text NOT NULL,
    UNIQUE (company_id, plant_id, code)
);

-- ============================================================
-- 4. Parties
-- ============================================================

CREATE TABLE customer (
    customer_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    code            text NOT NULL,
    name            text NOT NULL,
    gstin           text,
    pan             text,
    state_code      text,
    credit_limit    numeric(18,2) NOT NULL DEFAULT 0 CHECK (credit_limit >= 0),
    credit_days     integer NOT NULL DEFAULT 0 CHECK (credit_days >= 0),
    is_active       boolean NOT NULL DEFAULT true,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    version         integer NOT NULL DEFAULT 1,
    UNIQUE (company_id, code)
);

CREATE TABLE supplier (
    supplier_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    code            text NOT NULL,
    name            text NOT NULL,
    gstin           text,
    pan             text,
    state_code      text,
    credit_days     integer NOT NULL DEFAULT 0 CHECK (credit_days >= 0),
    is_active       boolean NOT NULL DEFAULT true,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    version         integer NOT NULL DEFAULT 1,
    UNIQUE (company_id, code)
);

-- ============================================================
-- 5. Engineering (BOM)
-- ============================================================

CREATE TABLE bom_header (
    bom_id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    parent_item_id  uuid NOT NULL REFERENCES item(item_id),
    UNIQUE (company_id, parent_item_id)
);

CREATE TABLE bom_version (
    bom_version_id  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    bom_id          uuid NOT NULL REFERENCES bom_header(bom_id),
    revision        integer NOT NULL CHECK (revision >= 0),
    status          text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','APPROVED','INACTIVE')),
    effective_from  date,
    effective_to    date,
    approved_by     uuid REFERENCES app_user(user_id),
    approved_at     timestamptz,
    created_by      uuid REFERENCES app_user(user_id),
    created_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (bom_id, revision),
    CHECK (effective_to IS NULL OR effective_from IS NULL OR effective_to >= effective_from),
    CHECK (status <> 'APPROVED' OR approved_at IS NOT NULL)
);

CREATE TABLE bom_component (
    bom_component_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    bom_version_id  uuid NOT NULL REFERENCES bom_version(bom_version_id),
    line_no         integer NOT NULL CHECK (line_no > 0),
    component_item_id uuid NOT NULL REFERENCES item(item_id),
    qty_per_unit    numeric(18,6) NOT NULL CHECK (qty_per_unit > 0),   -- per one unit of parent [D]
    uom_id          uuid NOT NULL REFERENCES uom(uom_id),
    scrap_pct       numeric(7,4) NOT NULL DEFAULT 0 CHECK (scrap_pct >= 0 AND scrap_pct < 100),   -- [Q5]
    process_loss_pct numeric(7,4) NOT NULL DEFAULT 0 CHECK (process_loss_pct >= 0 AND process_loss_pct < 100),
    operation_id    uuid,                                                -- FK added with routing (Stage 4)
    reserve_at_release boolean NOT NULL DEFAULT true,
    UNIQUE (bom_version_id, line_no)
);

-- ============================================================
-- 6. Sales
-- ============================================================

CREATE TABLE sales_order (
    sales_order_id  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    plant_id        uuid NOT NULL REFERENCES plant(plant_id),
    fy_id           uuid NOT NULL REFERENCES financial_year(fy_id),
    doc_number      text NOT NULL,
    doc_date        date NOT NULL,
    order_type      text NOT NULL CHECK (order_type IN ('REGULAR','JOB','SAMPLE')),
    customer_id     uuid NOT NULL REFERENCES customer(customer_id),
    customer_po_no  text,
    customer_po_date date,
    status          text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SUBMITTED','APPROVED','PARTIALLY_COMPLETED','COMPLETED','CLOSED','CANCELLED')),
    version         integer NOT NULL DEFAULT 1,
    total_value     numeric(18,2) NOT NULL DEFAULT 0,
    created_by      uuid REFERENCES app_user(user_id),
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_by      uuid REFERENCES app_user(user_id),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (company_id, plant_id, fy_id, doc_number)
);

CREATE TABLE sales_order_line (
    sales_order_line_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    sales_order_id  uuid NOT NULL REFERENCES sales_order(sales_order_id),
    line_no         integer NOT NULL CHECK (line_no > 0),
    item_id         uuid NOT NULL REFERENCES item(item_id),
    customer_part_no text,
    uom_id          uuid NOT NULL REFERENCES uom(uom_id),
    ordered_qty     numeric(18,3) NOT NULL CHECK (ordered_qty > 0),
    rate            numeric(18,4) NOT NULL CHECK (rate >= 0),
    discount_pct    numeric(7,4) NOT NULL DEFAULT 0 CHECK (discount_pct >= 0 AND discount_pct <= 100),
    line_value      numeric(18,2) NOT NULL CHECK (line_value >= 0),  -- stored, never blank (gap G7)
    tax_rate_pct    numeric(7,4) NOT NULL DEFAULT 0 CHECK (tax_rate_pct >= 0),
    -- Counters, updated in the same transaction as the posting that moves them (rule R6)
    produced_qty    numeric(18,3) NOT NULL DEFAULT 0 CHECK (produced_qty >= 0),
    dispatched_qty  numeric(18,3) NOT NULL DEFAULT 0 CHECK (dispatched_qty >= 0),
    invoiced_qty    numeric(18,3) NOT NULL DEFAULT 0 CHECK (invoiced_qty >= 0),
    cancelled_qty   numeric(18,3) NOT NULL DEFAULT 0 CHECK (cancelled_qty >= 0),
    UNIQUE (sales_order_id, line_no),
    CHECK (invoiced_qty <= dispatched_qty),
    CHECK (dispatched_qty <= ordered_qty)
);

CREATE TABLE delivery_schedule (
    delivery_schedule_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    sales_order_line_id uuid NOT NULL REFERENCES sales_order_line(sales_order_line_id),
    due_date        date NOT NULL,
    qty             numeric(18,3) NOT NULL CHECK (qty > 0)
);

CREATE TABLE sales_invoice (
    sales_invoice_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    plant_id        uuid NOT NULL REFERENCES plant(plant_id),
    fy_id           uuid NOT NULL REFERENCES financial_year(fy_id),
    doc_number      text NOT NULL,
    doc_date        date NOT NULL,
    customer_id     uuid NOT NULL REFERENCES customer(customer_id),
    status          text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SUBMITTED','POSTED','CANCELLED')),
    taxable_value   numeric(18,2) NOT NULL DEFAULT 0,
    tax_value       numeric(18,2) NOT NULL DEFAULT 0,
    other_charges   numeric(18,2) NOT NULL DEFAULT 0,
    rounding_off    numeric(18,2) NOT NULL DEFAULT 0,
    net_value       numeric(18,2) NOT NULL DEFAULT 0,
    irn             text,                                  -- e-invoice, filled by adapter [Q8]
    ewb_no          text,                                  -- e-way bill
    snapshot_hash   text,                                  -- set on posting (C4)
    posted_at       timestamptz,
    version         integer NOT NULL DEFAULT 1,
    created_by      uuid REFERENCES app_user(user_id),
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_by      uuid REFERENCES app_user(user_id),
    updated_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (company_id, plant_id, fy_id, doc_number),
    CHECK (net_value = taxable_value + tax_value + other_charges + rounding_off)
);

CREATE TABLE sales_invoice_line (
    sales_invoice_line_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    sales_invoice_id uuid NOT NULL REFERENCES sales_invoice(sales_invoice_id),
    line_no         integer NOT NULL CHECK (line_no > 0),
    sales_order_line_id uuid NOT NULL REFERENCES sales_order_line(sales_order_line_id),
    item_id         uuid NOT NULL REFERENCES item(item_id),
    hsn_code        text,
    qty             numeric(18,3) NOT NULL CHECK (qty > 0),
    rate            numeric(18,4) NOT NULL CHECK (rate >= 0),
    taxable_value   numeric(18,2) NOT NULL CHECK (taxable_value >= 0),
    tax_rate_pct    numeric(7,4) NOT NULL CHECK (tax_rate_pct >= 0),
    tax_value       numeric(18,2) NOT NULL CHECK (tax_value >= 0),
    line_total      numeric(18,2) NOT NULL CHECK (line_total >= 0),   -- stored (gap G7)
    UNIQUE (sales_invoice_id, line_no),
    CHECK (line_total = taxable_value + tax_value)
);

-- ============================================================
-- 7. Reservation and stock
-- ============================================================

CREATE TABLE reservation (
    reservation_id  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    plant_id        uuid NOT NULL REFERENCES plant(plant_id),
    item_id         uuid NOT NULL REFERENCES item(item_id),
    warehouse_id    uuid NOT NULL REFERENCES warehouse(warehouse_id),
    sales_order_line_id uuid REFERENCES sales_order_line(sales_order_line_id),
    qty             numeric(18,3) NOT NULL CHECK (qty > 0),
    status          text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','RELEASED')),
    created_at      timestamptz NOT NULL DEFAULT now()
);

-- Append-only. Every movement has a source document (rule R10).
CREATE TABLE stock_ledger (
    ledger_id       bigserial PRIMARY KEY,
    company_id      uuid NOT NULL REFERENCES company(company_id),
    plant_id        uuid NOT NULL REFERENCES plant(plant_id),
    warehouse_id    uuid NOT NULL REFERENCES warehouse(warehouse_id),
    item_id         uuid NOT NULL REFERENCES item(item_id),
    movement_type   text NOT NULL CHECK (movement_type IN (
                        'RECEIPT_RM','RECEIPT_RETURN_IN','ISSUE_PROD','CONSUME_PROD','RECEIPT_FG',
                        'RECEIPT_REJECT','RECEIPT_SCRAP','ISSUE_DISPATCH','ISSUE_VENDOR','RECEIPT_VENDOR',
                        'RETURN_PURCHASE','TRANSFER_OUT','TRANSFER_IN','ADJ_IN','ADJ_OUT','REVERSAL')),
    qty_in          numeric(18,3) NOT NULL DEFAULT 0 CHECK (qty_in >= 0),
    qty_out         numeric(18,3) NOT NULL DEFAULT 0 CHECK (qty_out >= 0),
    CHECK ((qty_in > 0) <> (qty_out > 0)),
    unit_cost       numeric(18,4),
    source_doc_type text NOT NULL,
    source_doc_id   uuid NOT NULL,                         -- NOT NULL: rule R10
    source_line_id  uuid,
    posting_key     uuid NOT NULL,                         -- idempotency (R4)
    posted_at       timestamptz NOT NULL DEFAULT now(),
    posted_by       uuid REFERENCES app_user(user_id),
    UNIQUE (posting_key)                                   -- R4: one movement per posting key
);

-- Derived balance. Only the posting function may write it, in the same transaction (rule R10).
CREATE TABLE stock_balance (
    company_id      uuid NOT NULL REFERENCES company(company_id),
    plant_id        uuid NOT NULL REFERENCES plant(plant_id),
    warehouse_id    uuid NOT NULL REFERENCES warehouse(warehouse_id),
    item_id         uuid NOT NULL REFERENCES item(item_id),
    on_hand_qty     numeric(18,3) NOT NULL DEFAULT 0,
    reserved_qty    numeric(18,3) NOT NULL DEFAULT 0 CHECK (reserved_qty >= 0),
    PRIMARY KEY (warehouse_id, item_id),
    CHECK (reserved_qty <= on_hand_qty OR on_hand_qty < 0)   -- negative stock only via approved exception [Q13]
);

-- ============================================================
-- 8. Production
-- ============================================================

CREATE TABLE production_order (
    production_order_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    plant_id        uuid NOT NULL REFERENCES plant(plant_id),
    fy_id           uuid NOT NULL REFERENCES financial_year(fy_id),
    doc_number      text NOT NULL,
    doc_date        date NOT NULL,
    item_id         uuid NOT NULL REFERENCES item(item_id),
    bom_version_id  uuid NOT NULL REFERENCES bom_version(bom_version_id),   -- R1
    sales_order_line_id uuid REFERENCES sales_order_line(sales_order_line_id),
    planned_qty     numeric(18,3) NOT NULL CHECK (planned_qty > 0),
    produced_qty    numeric(18,3) NOT NULL DEFAULT 0 CHECK (produced_qty >= 0),
    planned_start   date,
    planned_end     date,
    priority        integer NOT NULL DEFAULT 5 CHECK (priority BETWEEN 1 AND 9),
    status          text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SUBMITTED','APPROVED','PARTIALLY_COMPLETED','COMPLETED','CLOSED','CANCELLED')),
    created_by      uuid REFERENCES app_user(user_id),
    created_at      timestamptz NOT NULL DEFAULT now(),
    UNIQUE (company_id, plant_id, fy_id, doc_number)
);

CREATE TABLE job_card (
    job_card_id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    plant_id        uuid NOT NULL REFERENCES plant(plant_id),
    fy_id           uuid NOT NULL REFERENCES financial_year(fy_id),
    doc_number      text NOT NULL,
    production_order_id uuid NOT NULL REFERENCES production_order(production_order_id),   -- R9
    bom_version_id  uuid NOT NULL REFERENCES bom_version(bom_version_id),                 -- frozen at release (G4)
    qty             numeric(18,3) NOT NULL CHECK (qty > 0),
    pending_qty     numeric(18,3) NOT NULL CHECK (pending_qty >= 0),
    status          text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','RELEASED','IN_PROGRESS','COMPLETED','CANCELLED')),
    released_by     uuid REFERENCES app_user(user_id),
    released_at     timestamptz,
    UNIQUE (company_id, plant_id, fy_id, doc_number),
    CHECK (pending_qty <= qty)
);

-- Material lines copied from the BOM snapshot at release.
CREATE TABLE job_card_material (
    job_card_material_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_card_id     uuid NOT NULL REFERENCES job_card(job_card_id),
    component_item_id uuid NOT NULL REFERENCES item(item_id),
    uom_id          uuid NOT NULL REFERENCES uom(uom_id),
    qty_per_unit    numeric(18,6) NOT NULL CHECK (qty_per_unit > 0),
    required_qty    numeric(18,3) NOT NULL CHECK (required_qty >= 0),   -- qty_per_unit x qty x (1+scrap) rounded per UOM
    issued_qty      numeric(18,3) NOT NULL DEFAULT 0 CHECK (issued_qty >= 0),
    consumed_qty    numeric(18,3) NOT NULL DEFAULT 0 CHECK (consumed_qty >= 0)
);

-- Append-only shop-floor entries (start, pause, resume, complete, produced, rejected, scrap, downtime).
CREATE TABLE production_entry (
    production_entry_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_card_id     uuid NOT NULL REFERENCES job_card(job_card_id),        -- R9
    production_order_id uuid NOT NULL REFERENCES production_order(production_order_id),
    entry_type      text NOT NULL CHECK (entry_type IN ('START','PAUSE','RESUME','COMPLETE','PRODUCED','REJECTED','SCRAP','REWORK','DOWNTIME')),
    qty             numeric(18,3) CHECK (qty IS NULL OR qty >= 0),
    reason_code     text,
    operator_id     uuid REFERENCES app_user(user_id),
    entered_at      timestamptz NOT NULL DEFAULT now(),
    posting_key     uuid NOT NULL UNIQUE                                   -- idempotency (R4)
);

-- ============================================================
-- 9. Quality
-- ============================================================

CREATE TABLE inspection (
    inspection_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    plant_id        uuid NOT NULL REFERENCES plant(plant_id),
    inspection_type text NOT NULL CHECK (inspection_type IN ('INCOMING','IN_PROCESS','FINAL','VENDOR','CUSTOMER_RETURN')),
    item_id         uuid NOT NULL REFERENCES item(item_id),
    source_doc_type text NOT NULL,
    source_doc_id   uuid NOT NULL,
    inspected_qty  numeric(18,3) NOT NULL CHECK (inspected_qty > 0),
    accepted_qty    numeric(18,3) NOT NULL CHECK (accepted_qty >= 0),
    rejected_qty    numeric(18,3) NOT NULL CHECK (rejected_qty >= 0),
    inspected_by    uuid REFERENCES app_user(user_id),
    inspected_at    timestamptz NOT NULL DEFAULT now(),
    CHECK (accepted_qty + rejected_qty = inspected_qty)                    -- rule R7
);

-- ============================================================
-- 10. Integration outbox and audit
-- ============================================================

CREATE TABLE outbox_event (
    outbox_id       bigserial PRIMARY KEY,
    company_id      uuid NOT NULL REFERENCES company(company_id),
    event_type      text NOT NULL,                  -- INVOICE_POSTED, EINVOICE_REQUESTED, TALLY_VOUCHER, MESSAGE_SEND
    aggregate_type  text NOT NULL,
    aggregate_id    uuid NOT NULL,
    idempotency_key text NOT NULL UNIQUE,           -- C6
    payload         jsonb NOT NULL,                 -- built by the same serializer as print (C5)
    status          text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENT','FAILED','DEAD')),
    attempts        integer NOT NULL DEFAULT 0,
    last_error      text,
    created_at      timestamptz NOT NULL DEFAULT now(),
    sent_at         timestamptz
);

CREATE TABLE audit_log (
    audit_id        bigserial PRIMARY KEY,
    company_id      uuid NOT NULL REFERENCES company(company_id),
    user_id         uuid REFERENCES app_user(user_id),
    action          text NOT NULL,                  -- CREATE, UPDATE, SUBMIT, APPROVE, POST, CANCEL, DENY
    entity_type     text NOT NULL,
    entity_id       uuid NOT NULL,
    before_json     jsonb,
    after_json      jsonb,
    reason          text,
    occurred_at     timestamptz NOT NULL DEFAULT now()
);

-- ============================================================
-- 11. Integrity triggers
-- ============================================================

-- Stock ledger is append-only (rule R10, C8).
CREATE OR REPLACE FUNCTION forbid_change() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'table % is append-only', TG_TABLE_NAME
        USING ERRCODE = 'insufficient_privilege';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER stock_ledger_no_update BEFORE UPDATE OR DELETE ON stock_ledger
    FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TRIGGER production_entry_no_update BEFORE UPDATE OR DELETE ON production_entry
    FOR EACH ROW EXECUTE FUNCTION forbid_change();

CREATE TRIGGER audit_log_no_update BEFORE UPDATE OR DELETE ON audit_log
    FOR EACH ROW EXECUTE FUNCTION forbid_change();

-- Closed financial year blocks new documents (rule R14).
CREATE OR REPLACE FUNCTION block_closed_fy() RETURNS trigger AS $$
DECLARE
    fy_status text;
BEGIN
    SELECT status INTO fy_status FROM financial_year WHERE fy_id = NEW.fy_id;
    IF fy_status = 'CLOSED' THEN
        RAISE EXCEPTION 'financial year is closed (rule R14)';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER sales_order_fy_open BEFORE INSERT ON sales_order
    FOR EACH ROW EXECUTE FUNCTION block_closed_fy();
CREATE TRIGGER sales_invoice_fy_open BEFORE INSERT ON sales_invoice
    FOR EACH ROW EXECUTE FUNCTION block_closed_fy();
CREATE TRIGGER production_order_fy_open BEFORE INSERT ON production_order
    FOR EACH ROW EXECUTE FUNCTION block_closed_fy();
CREATE TRIGGER job_card_fy_open BEFORE INSERT ON job_card
    FOR EACH ROW EXECUTE FUNCTION block_closed_fy();

-- Approved BOM versions are immutable (rule R11, spec 6).
CREATE OR REPLACE FUNCTION forbid_approved_bom_change() RETURNS trigger AS $$
BEGIN
    IF OLD.status = 'APPROVED' AND (TG_OP = 'DELETE' OR NEW.status = 'DRAFT') THEN
        RAISE EXCEPTION 'approved BOM version % cannot be changed', OLD.bom_version_id;
    END IF;
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER bom_version_locked BEFORE UPDATE OR DELETE ON bom_version
    FOR EACH ROW EXECUTE FUNCTION forbid_approved_bom_change();

CREATE OR REPLACE FUNCTION forbid_component_change_on_approved() RETURNS trigger AS $$
DECLARE
    v_status text;
    v_id uuid;
BEGIN
    v_id := COALESCE(NEW.bom_version_id, OLD.bom_version_id);
    SELECT status INTO v_status FROM bom_version WHERE bom_version_id = v_id;
    IF v_status = 'APPROVED' THEN
        RAISE EXCEPTION 'components of approved BOM version % are locked', v_id;
    END IF;
    RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER bom_component_locked BEFORE INSERT OR UPDATE OR DELETE ON bom_component
    FOR EACH ROW EXECUTE FUNCTION forbid_component_change_on_approved();

COMMIT;

-- Notes on checks NOT enforced by constraints (enforced in the posting engine, rules R2, R6, R3):
--   R2  issue quantity <= available (on_hand - reserved), under row lock on stock_balance
--   R6  invoice qty <= dispatched_qty - invoiced_qty on sales_order_line, under row lock
--   R3  vendor return <= vendor-held balance, under row lock on vendor ledger (Stage 5)
--   C7  nightly reconciliation of stock_balance against stock_ledger sums
