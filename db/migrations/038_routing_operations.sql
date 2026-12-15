-- TForge migration 038: routing, part 2a. Job cards run operation by operation.
-- A job has a routing when its BOM lines name operations (Stage 4 part 1). At release the
-- operations of the job are sequenced by their first BOM line. Then:
--   * each operation starts only after the one before it is DONE, and only one runs at a time;
--   * material is issued only to the operation that owns it, and only while that operation runs;
--   * an intermediate operation records good quantity (cannot exceed the operation before it);
--   * the last operation posts finished goods (PRODUCED), and finishing it needs everything produced.
-- Jobs with no routing (no BOM operations) keep the job-level flow unchanged.
-- Limits (part 2b): WIP is held in one WIP store per job, so WIP per operation is shown as quantity,
-- not as separate stock. Rejects and scrap per operation, process inspection and sub-contract are later.
BEGIN;

ALTER TABLE job_card_material ADD COLUMN IF NOT EXISTS operation_id uuid REFERENCES operation(operation_id);
ALTER TABLE production_entry  ADD COLUMN IF NOT EXISTS operation_id uuid REFERENCES operation(operation_id);
ALTER TABLE operation ADD COLUMN IF NOT EXISTS inspection_required boolean NOT NULL DEFAULT false;
ALTER TABLE operation ADD COLUMN IF NOT EXISTS is_subcontract boolean NOT NULL DEFAULT false;
-- Sub-contract material: what is with the vendor = vendor issued - vendor returned - consumed (at vendor).
ALTER TABLE job_card_material ADD COLUMN IF NOT EXISTS vendor_issued_qty    numeric(18,3) NOT NULL DEFAULT 0 CHECK (vendor_issued_qty >= 0);
ALTER TABLE job_card_material ADD COLUMN IF NOT EXISTS vendor_returned_qty  numeric(18,3) NOT NULL DEFAULT 0 CHECK (vendor_returned_qty >= 0);
ALTER TABLE job_card_material ADD COLUMN IF NOT EXISTS vendor_issued_value  numeric(18,2) NOT NULL DEFAULT 0 CHECK (vendor_issued_value >= 0);
ALTER TABLE job_card_material ADD COLUMN IF NOT EXISTS vendor_returned_value numeric(18,2) NOT NULL DEFAULT 0 CHECK (vendor_returned_value >= 0);

CREATE TABLE job_card_operation (
    job_card_operation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    job_card_id     uuid NOT NULL REFERENCES job_card(job_card_id),
    company_id      uuid NOT NULL REFERENCES company(company_id),
    operation_id    uuid NOT NULL REFERENCES operation(operation_id),
    seq_no          integer NOT NULL CHECK (seq_no > 0),
    status          text NOT NULL DEFAULT 'NOT_STARTED' CHECK (status IN ('NOT_STARTED','RUNNING','PAUSED','DONE')),
    good_qty        numeric(18,3) NOT NULL DEFAULT 0 CHECK (good_qty >= 0),
    rejected_qty    numeric(18,3) NOT NULL DEFAULT 0 CHECK (rejected_qty >= 0),
    scrap_qty       numeric(18,3) NOT NULL DEFAULT 0 CHECK (scrap_qty >= 0),
    started_at      timestamptz,
    finished_at     timestamptz,
    UNIQUE (job_card_id, operation_id),
    UNIQUE (job_card_id, seq_no)
);
CREATE TRIGGER audit_job_card_operation AFTER INSERT OR UPDATE OR DELETE ON job_card_operation
    FOR EACH ROW EXECUTE FUNCTION audit_row('job_card_operation_id');

-- Release: as before, and now also sequence the operations of the job.
CREATE OR REPLACE FUNCTION release_job(p_job uuid, p_user uuid) RETURNS void AS $$
DECLARE
    jc record;
    n   integer;
BEGIN
    SELECT status INTO jc FROM job_card WHERE job_card_id = p_job FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'job card % not found', p_job;
    END IF;
    IF jc.status <> 'DRAFT' THEN
        RAISE EXCEPTION 'JOB_NOT_DRAFT: a job can be released only from draft (job is %)', jc.status;
    END IF;
    SELECT count(*) INTO n FROM job_card_material WHERE job_card_id = p_job;
    IF n = 0 THEN
        RAISE EXCEPTION 'NO_MATERIALS: the job has no material lines to issue';
    END IF;

    -- Each material takes the operation of its BOM line.
    UPDATE job_card_material m SET operation_id = bc.operation_id
      FROM job_card j, bom_component bc
     WHERE m.job_card_id = p_job AND j.job_card_id = p_job
       AND bc.bom_version_id = j.bom_version_id AND bc.component_item_id = m.component_item_id;

    IF EXISTS (SELECT 1 FROM job_card_material WHERE job_card_id = p_job AND operation_id IS NOT NULL) THEN
        IF EXISTS (SELECT 1 FROM job_card_material WHERE job_card_id = p_job AND operation_id IS NULL) THEN
            RAISE EXCEPTION 'ROUTING_INCOMPLETE: some material lines have no operation on the BOM';
        END IF;
        WITH j AS (SELECT company_id, bom_version_id FROM job_card WHERE job_card_id = p_job),
        ops AS (
            SELECT bc.operation_id, min(bc.line_no) AS first_line
              FROM bom_component bc, j
             WHERE bc.bom_version_id = j.bom_version_id
               AND bc.operation_id IN (SELECT operation_id FROM job_card_material WHERE job_card_id = p_job)
             GROUP BY bc.operation_id)
        INSERT INTO job_card_operation (job_card_id, company_id, operation_id, seq_no)
        SELECT p_job, j.company_id, ops.operation_id, row_number() OVER (ORDER BY ops.first_line)
          FROM ops, j;
    END IF;

    IF op_is_subcontract((SELECT operation_id FROM job_card_operation WHERE job_card_id = p_job ORDER BY seq_no DESC LIMIT 1)) THEN
        RAISE EXCEPTION 'SUBCONTRACT_LAST: a sub-contract operation cannot be the last operation yet';
    END IF;

    UPDATE job_card SET status = 'RELEASED', released_by = p_user, released_at = now() WHERE job_card_id = p_job;
END;
$$ LANGUAGE plpgsql;

-- Issue: the job-level rule as before. On a routed job the material's operation must be running.
CREATE OR REPLACE FUNCTION post_shop_issue(p_job uuid, p_raw uuid, p_wip uuid, p_item uuid, p_qty numeric, p_user uuid)
RETURNS numeric AS $$
DECLARE
    jc         record;
    mat        record;
    last_entry text;
    rw         record;
    op         record;
    v_out      bigint;
    v_val      numeric;
BEGIN
    SELECT company_id, plant_id, status INTO jc FROM job_card WHERE job_card_id = p_job FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'job card % not found', p_job;
    END IF;
    IF jc.status <> 'IN_PROGRESS' THEN
        RAISE EXCEPTION 'JOB_NOT_IN_PROGRESS: job card is %', jc.status;
    END IF;

    SELECT entry_type INTO last_entry FROM production_entry
     WHERE job_card_id = p_job AND entry_type IN ('START', 'PAUSE', 'RESUME', 'COMPLETE') ORDER BY entered_at DESC, production_entry_id DESC LIMIT 1;
    IF last_entry IS NULL OR last_entry NOT IN ('START', 'RESUME') THEN
        RAISE EXCEPTION 'PROCESS_NOT_RUNNING: the last entry for this job card is %', COALESCE(last_entry, 'none');
    END IF;

    SELECT * INTO mat FROM job_card_material
     WHERE job_card_id = p_job AND component_item_id = p_item FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'ITEM_NOT_IN_BOM: this item is not a material of the job card';
    END IF;
    IF op_is_subcontract(mat.operation_id) THEN
        RAISE EXCEPTION 'SUBCONTRACT_MATERIAL: this material goes to the vendor; use a vendor issue';
    END IF;

    IF EXISTS (SELECT 1 FROM job_card_operation WHERE job_card_id = p_job) THEN
        IF mat.operation_id IS NULL THEN
            RAISE EXCEPTION 'ROUTING_INCOMPLETE: this material has no operation';
        END IF;
        SELECT status INTO op FROM job_card_operation WHERE job_card_id = p_job AND operation_id = mat.operation_id;
        IF op.status IS DISTINCT FROM 'RUNNING' THEN
            RAISE EXCEPTION 'OPERATION_NOT_RUNNING: this material is issued to an operation that is %', COALESCE(op.status, 'not on this job');
        END IF;
    END IF;

    SELECT kind, plant_id INTO rw FROM warehouse WHERE warehouse_id = p_raw AND company_id = jc.company_id;
    IF NOT FOUND OR rw.kind <> 'RAW' OR rw.plant_id <> jc.plant_id THEN
        RAISE EXCEPTION 'raw store must be a RAW store of the job card''s plant';
    END IF;
    SELECT kind, plant_id INTO rw FROM warehouse WHERE warehouse_id = p_wip AND company_id = jc.company_id;
    IF NOT FOUND OR rw.kind <> 'WIP' OR rw.plant_id <> jc.plant_id THEN
        RAISE EXCEPTION 'WIP store must be a WIP store of the job card''s plant';
    END IF;

    v_out := post_stock_movement(jc.company_id, jc.plant_id, p_raw, p_item, 'TRANSFER_OUT', p_qty,
        'JOB_CARD_ISSUE', p_job, mat.job_card_material_id, gen_random_uuid(), NULL, p_user, false, NULL);
    SELECT value_amount INTO v_val FROM stock_ledger WHERE ledger_id = v_out;

    PERFORM post_stock_movement(jc.company_id, jc.plant_id, p_wip, p_item, 'TRANSFER_IN', p_qty,
        'JOB_CARD_ISSUE', p_job, mat.job_card_material_id, gen_random_uuid(), NULL, p_user, false, v_val);

    UPDATE job_card_material
       SET issued_qty   = issued_qty + p_qty,
           issued_value = issued_value + v_val
     WHERE job_card_material_id = mat.job_card_material_id;

    RETURN v_val;
END;
$$ LANGUAGE plpgsql;

-- Job-level start, pause, resume, complete: not on a routed job (use the operation actions).
CREATE OR REPLACE FUNCTION post_production_entry(p_job uuid, p_type text, p_user uuid)
RETURNS uuid AS $$
DECLARE
    jc         record;
    last_entry text;
    v_running  boolean;
    v_status   text;
    v_id       uuid;
BEGIN
    SELECT company_id, plant_id, status, production_order_id INTO jc
      FROM job_card WHERE job_card_id = p_job FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'job card % not found', p_job;
    END IF;
    IF EXISTS (SELECT 1 FROM job_card_operation WHERE job_card_id = p_job) THEN
        RAISE EXCEPTION 'ROUTED_JOB: this job runs by operation; use the operation start, pause, resume and finish';
    END IF;

    SELECT entry_type INTO last_entry FROM production_entry
     WHERE job_card_id = p_job AND entry_type IN ('START', 'PAUSE', 'RESUME', 'COMPLETE') ORDER BY entered_at DESC, production_entry_id DESC LIMIT 1;
    v_running := last_entry IN ('START', 'RESUME');
    v_status := jc.status;

    IF p_type = 'START' THEN
        IF jc.status <> 'RELEASED' THEN
            RAISE EXCEPTION 'JOB_NOT_RELEASED: a job can only start once released (job is %)', jc.status;
        END IF;
        v_status := 'IN_PROGRESS';
    ELSIF p_type = 'PAUSE' THEN
        IF NOT v_running THEN
            RAISE EXCEPTION 'NOT_RUNNING: there is nothing to pause';
        END IF;
    ELSIF p_type = 'RESUME' THEN
        IF last_entry IS DISTINCT FROM 'PAUSE' THEN
            RAISE EXCEPTION 'NOT_PAUSED: the job is not paused';
        END IF;
    ELSIF p_type = 'COMPLETE' THEN
        IF jc.status <> 'IN_PROGRESS' THEN
            RAISE EXCEPTION 'JOB_NOT_IN_PROGRESS: job card is %', jc.status;
        END IF;
        v_status := 'COMPLETED';
    ELSE
        RAISE EXCEPTION 'ENTRY_NOT_SUPPORTED: % is not a status change', p_type;
    END IF;

    INSERT INTO production_entry (job_card_id, production_order_id, entry_type, operator_id, posting_key)
    VALUES (p_job, jc.production_order_id, p_type, p_user, gen_random_uuid())
    RETURNING production_entry_id INTO v_id;

    IF v_status <> jc.status THEN
        UPDATE job_card SET status = v_status WHERE job_card_id = p_job;
    END IF;

    RETURN v_id;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION op_is_subcontract(p_op uuid) RETURNS boolean AS $$
    SELECT COALESCE((SELECT is_subcontract FROM operation WHERE operation_id = p_op), false);
$$ LANGUAGE sql STABLE;

-- Units that reached an operation: the job quantity for the first one, the good output of the one before for the rest.
CREATE OR REPLACE FUNCTION op_in_qty(p_job uuid, p_seq integer) RETURNS numeric AS $$
DECLARE v numeric;
BEGIN
    IF p_seq = 1 THEN
        SELECT qty INTO v FROM job_card WHERE job_card_id = p_job;
    ELSE
        SELECT good_qty INTO v FROM job_card_operation WHERE job_card_id = p_job AND seq_no = p_seq - 1;
    END IF;
    RETURN COALESCE(v, 0);
END;
$$ LANGUAGE plpgsql;

-- Units inspected (accepted) at an operation so far.
CREATE OR REPLACE FUNCTION op_inspected_total(p_jo uuid) RETURNS numeric AS $$
    SELECT COALESCE(sum(accepted_qty), 0) FROM inspection
     WHERE source_doc_type = 'JOB_CARD_OPERATION' AND source_doc_id = p_jo;
$$ LANGUAGE sql STABLE;

-- Operation actions: START, PAUSE, RESUME, FINISH. One operation runs at a time, in sequence.
CREATE OR REPLACE FUNCTION post_operation_action(p_job uuid, p_op uuid, p_action text, p_user uuid)
RETURNS uuid AS $$
DECLARE
    jc        record;
    jo        record;
    v_prev_open integer;
    v_running integer;
    v_last    integer;
    v_entry   text;
    v_id      uuid;
    v_new     text;
BEGIN
    SELECT company_id, plant_id, status, production_order_id INTO jc
      FROM job_card WHERE job_card_id = p_job FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'job card % not found', p_job;
    END IF;
    IF jc.status NOT IN ('RELEASED', 'IN_PROGRESS') THEN
        RAISE EXCEPTION 'JOB_NOT_IN_PROGRESS: job card is %', jc.status;
    END IF;
    SELECT * INTO jo FROM job_card_operation WHERE job_card_id = p_job AND operation_id = p_op FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'NOT_ON_ROUTING: this operation is not on the job card';
    END IF;
    SELECT count(*) INTO v_running FROM job_card_operation WHERE job_card_id = p_job AND status IN ('RUNNING', 'PAUSED') AND operation_id <> p_op;
    SELECT count(*) INTO v_prev_open FROM job_card_operation WHERE job_card_id = p_job AND seq_no < jo.seq_no AND status <> 'DONE';
    SELECT max(seq_no) INTO v_last FROM job_card_operation WHERE job_card_id = p_job;

    IF p_action = 'START' THEN
        IF jo.status <> 'NOT_STARTED' THEN
            RAISE EXCEPTION 'OPERATION_NOT_READY: this operation is already %', jo.status;
        END IF;
        IF v_prev_open > 0 THEN
            RAISE EXCEPTION 'PREVIOUS_OPERATION_NOT_DONE: finish the operation before this one first';
        END IF;
        IF v_running > 0 THEN
            RAISE EXCEPTION 'OPERATION_ALREADY_RUNNING: another operation on this job is running or paused';
        END IF;
        v_new := 'RUNNING';
        v_entry := 'START';
    ELSIF p_action = 'PAUSE' THEN
        IF jo.status <> 'RUNNING' THEN
            RAISE EXCEPTION 'NOT_RUNNING: this operation is not running';
        END IF;
        v_new := 'PAUSED';
        v_entry := 'PAUSE';
    ELSIF p_action = 'RESUME' THEN
        IF jo.status <> 'PAUSED' THEN
            RAISE EXCEPTION 'NOT_PAUSED: this operation is not paused';
        END IF;
        v_new := 'RUNNING';
        v_entry := 'RESUME';
    ELSIF p_action = 'FINISH' THEN
        IF jo.status NOT IN ('RUNNING', 'PAUSED') THEN
            RAISE EXCEPTION 'NOT_RUNNING: this operation is not running';
        END IF;
        IF jo.seq_no = v_last THEN
            -- The last operation finishes the job: every unit must already be posted as finished goods.
            IF (SELECT pending_qty FROM job_card WHERE job_card_id = p_job) > 0 THEN
                RAISE EXCEPTION 'QTY_PENDING: produce all units before finishing the last operation';
            END IF;
        ELSE
            -- Batch rule: every unit that reached this operation must be good, rejected or scrapped
            -- before it closes, so no unit is left behind a finished operation.
            IF jo.good_qty + jo.rejected_qty + jo.scrap_qty <> op_in_qty(p_job, jo.seq_no) THEN
                RAISE EXCEPTION 'OPERATION_INCOMPLETE: every unit that reached this operation must be good, rejected or scrapped before it is finished';
            END IF;
        END IF;
        IF op_is_subcontract(jo.operation_id) AND EXISTS (
               SELECT 1 FROM job_card_material m
                WHERE m.job_card_id = p_job AND m.operation_id = jo.operation_id
                  AND m.vendor_issued_qty - m.vendor_returned_qty - m.consumed_qty > 0) THEN
            RAISE EXCEPTION 'MATERIAL_AT_VENDOR: return the unused material from the vendor before finishing this operation';
        END IF;
        v_new := 'DONE';
        v_entry := 'COMPLETE';
    ELSE
        RAISE EXCEPTION 'ACTION_NOT_SUPPORTED: % is not an operation action', p_action;
    END IF;

    UPDATE job_card_operation
       SET status = v_new,
           started_at = CASE WHEN p_action = 'START' THEN now() ELSE started_at END,
           finished_at = CASE WHEN v_new = 'DONE' THEN now() ELSE finished_at END
     WHERE job_card_operation_id = jo.job_card_operation_id;

    INSERT INTO production_entry (job_card_id, production_order_id, entry_type, operation_id, operator_id, posting_key)
    VALUES (p_job, jc.production_order_id, v_entry, p_op, p_user, gen_random_uuid())
    RETURNING production_entry_id INTO v_id;

    IF p_action = 'START' AND jc.status = 'RELEASED' THEN
        UPDATE job_card SET status = 'IN_PROGRESS' WHERE job_card_id = p_job;
    END IF;
    IF p_action = 'FINISH' AND jo.seq_no = v_last THEN
        UPDATE job_card SET status = 'COMPLETED' WHERE job_card_id = p_job;
    END IF;

    RETURN v_id;
END;
$$ LANGUAGE plpgsql;

-- Intermediate output: good quantity of an operation that is not the last one.
-- It cannot pass the operation before it, and it cannot exceed the job quantity.
CREATE OR REPLACE FUNCTION post_operation_output(p_job uuid, p_op uuid, p_qty numeric, p_user uuid)
RETURNS numeric AS $$
DECLARE
    jo       record;
    v_last   integer;
    v_prev   numeric;
    v_qty    numeric;
    v_jobqty numeric;
    v_in     numeric;
BEGIN
    IF p_qty IS NULL OR p_qty <= 0 THEN
        RAISE EXCEPTION 'quantity must be positive';
    END IF;
    SELECT * INTO jo FROM job_card_operation WHERE job_card_id = p_job AND operation_id = p_op FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'NOT_ON_ROUTING: this operation is not on the job card';
    END IF;
    IF jo.status <> 'RUNNING' THEN
        RAISE EXCEPTION 'OPERATION_NOT_RUNNING: this operation is %', jo.status;
    END IF;
    IF op_is_subcontract(p_op) THEN
        RAISE EXCEPTION 'SUBCONTRACT_OUTPUT: good units at a sub-contract operation come from the vendor receipt';
    END IF;
    SELECT max(seq_no) INTO v_last FROM job_card_operation WHERE job_card_id = p_job;
    IF jo.seq_no = v_last THEN
        RAISE EXCEPTION 'LAST_OPERATION: the last operation posts finished goods (produced), not operation output';
    END IF;
    SELECT qty INTO v_jobqty FROM job_card WHERE job_card_id = p_job;
    v_qty := jo.good_qty + p_qty;
    IF v_qty > v_jobqty THEN
        RAISE EXCEPTION 'OVER_JOB_QTY: the job is for % units', v_jobqty;
    END IF;
    v_in := op_in_qty(p_job, jo.seq_no);
    IF v_qty + jo.rejected_qty + jo.scrap_qty > v_in THEN
        RAISE EXCEPTION 'OVER_IN_QTY: only % units are available to pass this operation', v_in - jo.good_qty - jo.rejected_qty - jo.scrap_qty;
    END IF;
    IF EXISTS (SELECT 1 FROM operation WHERE operation_id = p_op AND inspection_required)
       AND v_qty > op_inspected_total(jo.job_card_operation_id) THEN
        RAISE EXCEPTION 'INSPECTION_REQUIRED: inspect the units before they are recorded as good';
    END IF;
    UPDATE job_card_operation SET good_qty = v_qty WHERE job_card_operation_id = jo.job_card_operation_id;
    RETURN v_qty;
END;
$$ LANGUAGE plpgsql;

-- Production output (finished goods). On a routed job it is the last operation, which must be running,
-- and it cannot exceed what the operation before it has passed.
CREATE OR REPLACE FUNCTION post_production_output(p_job uuid, p_type text, p_qty numeric,
                                       p_wip uuid, p_fg uuid, p_user uuid)
RETURNS numeric AS $$
DECLARE
    jc         record;
    last_entry text;
    po         record;
    mat        record;
    rw         record;
    lo         record;
    v_need     numeric;
    v_outstanding numeric;
    v_out      bigint;
    v_val      numeric;
    v_total    numeric := 0;
    v_fg_ledger bigint;
    v_routed   boolean;
    v_last     integer;
    v_prev     numeric;
    v_in       numeric;
BEGIN
    IF p_type NOT IN ('PRODUCED', 'REJECTED', 'SCRAP') THEN
        RAISE EXCEPTION 'OUTPUT_NOT_SUPPORTED: % is not an output type', p_type;
    END IF;
    IF p_qty IS NULL OR p_qty <= 0 THEN
        RAISE EXCEPTION 'quantity must be positive';
    END IF;

    SELECT company_id, plant_id, status, pending_qty, production_order_id INTO jc
      FROM job_card WHERE job_card_id = p_job FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'job card % not found', p_job;
    END IF;
    IF jc.status <> 'IN_PROGRESS' THEN
        RAISE EXCEPTION 'JOB_NOT_IN_PROGRESS: job card is %', jc.status;
    END IF;
    SELECT entry_type INTO last_entry FROM production_entry
     WHERE job_card_id = p_job AND entry_type IN ('START', 'PAUSE', 'RESUME', 'COMPLETE') ORDER BY entered_at DESC, production_entry_id DESC LIMIT 1;
    IF last_entry IS NULL OR last_entry NOT IN ('START', 'RESUME') THEN
        RAISE EXCEPTION 'PROCESS_NOT_RUNNING: the last entry for this job card is %', COALESCE(last_entry, 'none');
    END IF;

    v_routed := EXISTS (SELECT 1 FROM job_card_operation WHERE job_card_id = p_job);
    IF v_routed AND p_type <> 'PRODUCED' THEN
        RAISE EXCEPTION 'ROUTED_OUTPUT: record rejects and scrap by operation';
    END IF;
    IF v_routed AND p_type = 'PRODUCED' THEN
        SELECT * INTO lo FROM job_card_operation
         WHERE job_card_id = p_job AND status = 'RUNNING' AND seq_no = (SELECT max(seq_no) FROM job_card_operation WHERE job_card_id = p_job)
         FOR UPDATE;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'NOT_LAST_OPERATION: finished goods are posted by the last operation, which must be running';
        END IF;
        v_in := op_in_qty(p_job, lo.seq_no);
        IF lo.good_qty + p_qty + lo.rejected_qty + lo.scrap_qty > v_in THEN
            RAISE EXCEPTION 'OVER_IN_QTY: only % units are available to pass the last operation', v_in - lo.good_qty - lo.rejected_qty - lo.scrap_qty;
        END IF;
        IF EXISTS (SELECT 1 FROM operation WHERE operation_id = lo.operation_id AND inspection_required)
           AND lo.good_qty + p_qty > op_inspected_total(lo.job_card_operation_id) THEN
            RAISE EXCEPTION 'INSPECTION_REQUIRED: inspect the units before they are recorded as good';
        END IF;
    END IF;

    IF p_type = 'PRODUCED' THEN
        IF p_qty > jc.pending_qty THEN
            RAISE EXCEPTION 'OVER_PRODUCED: only % is pending on this job', jc.pending_qty;
        END IF;

        SELECT kind, plant_id INTO rw FROM warehouse WHERE warehouse_id = p_wip AND company_id = jc.company_id;
        IF NOT FOUND OR rw.kind <> 'WIP' OR rw.plant_id <> jc.plant_id THEN
            RAISE EXCEPTION 'WIP store must be a WIP store of the job card''s plant';
        END IF;
        SELECT kind, plant_id INTO rw FROM warehouse WHERE warehouse_id = p_fg AND company_id = jc.company_id;
        IF NOT FOUND OR rw.kind <> 'FINISHED' OR rw.plant_id <> jc.plant_id THEN
            RAISE EXCEPTION 'finished goods store must be a FINISHED store of the job card''s plant';
        END IF;

        -- Check every material line first, so nothing is posted unless all lines can be charged.
        FOR mat IN SELECT * FROM job_card_material WHERE job_card_id = p_job AND NOT op_is_subcontract(operation_id) FOR UPDATE LOOP
            v_need := round(mat.qty_per_unit * p_qty, 3);
            v_outstanding := mat.issued_qty - mat.returned_qty - mat.consumed_qty;
            IF v_need > v_outstanding THEN
                RAISE EXCEPTION 'MATERIAL_SHORT_AT_SHOP: % needs % but only % is at the shop floor; issue more first',
                    mat.component_item_id, v_need, v_outstanding;
            END IF;
        END LOOP;

        FOR mat IN SELECT * FROM job_card_material WHERE job_card_id = p_job AND NOT op_is_subcontract(operation_id) LOOP
            v_need := round(mat.qty_per_unit * p_qty, 3);
            IF v_need = 0 THEN
                CONTINUE;
            END IF;
            v_out := post_stock_movement(jc.company_id, jc.plant_id, p_wip, mat.component_item_id, 'CONSUME_PROD',
                v_need, 'JOB_CARD_OUTPUT', p_job, mat.job_card_material_id, gen_random_uuid(), NULL, p_user, false, NULL);
            SELECT value_amount INTO v_val FROM stock_ledger WHERE ledger_id = v_out;
            UPDATE job_card_material
               SET consumed_qty   = consumed_qty + v_need,
                   consumed_value = consumed_value + v_val
             WHERE job_card_material_id = mat.job_card_material_id;
            v_total := v_total + v_val;
        END LOOP;

        -- Finished goods come in at the material value charged to this output (no labour or overhead yet).
        v_fg_ledger := post_stock_movement(jc.company_id, jc.plant_id, p_fg,
            (SELECT item_id FROM production_order WHERE production_order_id = jc.production_order_id),
            'RECEIPT_FG', p_qty, 'JOB_CARD_OUTPUT', p_job, NULL, gen_random_uuid(), NULL, p_user, false, v_total);

        UPDATE job_card SET pending_qty = pending_qty - p_qty WHERE job_card_id = p_job;
        UPDATE production_order SET produced_qty = produced_qty + p_qty WHERE production_order_id = jc.production_order_id;
        IF v_routed THEN
            UPDATE job_card_operation SET good_qty = good_qty + p_qty WHERE job_card_operation_id = lo.job_card_operation_id;
        END IF;
    END IF;

    INSERT INTO production_entry (job_card_id, production_order_id, entry_type, qty, operator_id, posting_key)
    VALUES (p_job, jc.production_order_id, p_type, p_qty, p_user, gen_random_uuid());

    RETURN v_total;
END;
$$ LANGUAGE plpgsql;

-- Rejects and scrap at an operation. The units are not good, so they leave the job's count.
-- Each rejected unit carries the material of the operations up to this one (charged now, from WIP).
-- REJECTED goes to a REJECTED store (value kept there); SCRAP goes to a SCRAP store (the write-off).
CREATE OR REPLACE FUNCTION post_operation_reject(p_job uuid, p_op uuid, p_kind text, p_qty numeric,
                                                 p_reason text, p_wip uuid, p_store uuid, p_user uuid)
RETURNS numeric AS $$
DECLARE
    jc      record;
    jo      record;
    mat     record;
    rw      record;
    v_in    numeric;
    v_avail numeric;
    v_need  numeric;
    v_out   bigint;
    v_val   numeric;
    v_total numeric := 0;
    v_item  uuid;
    v_store_kind text;
BEGIN
    IF p_kind NOT IN ('REJECTED', 'SCRAP') THEN
        RAISE EXCEPTION 'OUTPUT_NOT_SUPPORTED: % is not a reject kind', p_kind;
    END IF;
    IF p_qty IS NULL OR p_qty <= 0 THEN
        RAISE EXCEPTION 'quantity must be positive';
    END IF;
    IF p_reason IS NULL OR length(btrim(p_reason)) < 2 THEN
        RAISE EXCEPTION 'REASON_REQUIRED: give a reason for the rejection or scrap';
    END IF;

    SELECT company_id, plant_id, status, pending_qty, production_order_id INTO jc
      FROM job_card WHERE job_card_id = p_job FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'job card % not found', p_job;
    END IF;
    IF jc.status <> 'IN_PROGRESS' THEN
        RAISE EXCEPTION 'JOB_NOT_IN_PROGRESS: job card is %', jc.status;
    END IF;
    SELECT * INTO jo FROM job_card_operation WHERE job_card_id = p_job AND operation_id = p_op FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'NOT_ON_ROUTING: this operation is not on the job card';
    END IF;
    IF jo.status <> 'RUNNING' THEN
        RAISE EXCEPTION 'OPERATION_NOT_RUNNING: this operation is %', jo.status;
    END IF;

    IF op_is_subcontract(p_op) THEN
        RAISE EXCEPTION 'SUBCONTRACT_REJECT: rejects at a sub-contract operation are not supported yet';
    END IF;
    v_in := op_in_qty(p_job, jo.seq_no);
    -- Units already inspected and accepted are kept for good output, so they cannot be rejected.
    v_avail := v_in - jo.good_qty - jo.rejected_qty - jo.scrap_qty
               - greatest(op_inspected_total(jo.job_card_operation_id) - jo.good_qty, 0);
    IF p_qty > v_avail THEN
        RAISE EXCEPTION 'OVER_IN_QTY: only % units are available to reject at this operation', v_avail;
    END IF;
    IF p_qty > jc.pending_qty THEN
        RAISE EXCEPTION 'OVER_PRODUCED: only % is pending on this job', jc.pending_qty;
    END IF;

    SELECT kind, plant_id INTO rw FROM warehouse WHERE warehouse_id = p_wip AND company_id = jc.company_id;
    IF NOT FOUND OR rw.kind <> 'WIP' OR rw.plant_id <> jc.plant_id THEN
        RAISE EXCEPTION 'WIP store must be a WIP store of the job card''s plant';
    END IF;
    v_store_kind := CASE WHEN p_kind = 'REJECTED' THEN 'REJECTED' ELSE 'SCRAP' END;
    SELECT kind, plant_id INTO rw FROM warehouse WHERE warehouse_id = p_store AND company_id = jc.company_id;
    IF NOT FOUND OR rw.plant_id <> jc.plant_id OR rw.kind <> v_store_kind THEN
        RAISE EXCEPTION 'store must be a % store of the job card''s plant', v_store_kind;
    END IF;

    -- Check every material of this operation and the ones before it, then charge them.
    FOR mat IN SELECT m.* FROM job_card_material m
                 JOIN job_card_operation j2 ON j2.job_card_id = m.job_card_id AND j2.operation_id = m.operation_id
                WHERE m.job_card_id = p_job AND j2.seq_no <= jo.seq_no AND NOT op_is_subcontract(m.operation_id) LOOP
        v_need := round(mat.qty_per_unit * p_qty, 3);
        IF v_need > mat.issued_qty - mat.returned_qty - mat.consumed_qty THEN
            RAISE EXCEPTION 'MATERIAL_SHORT_AT_SHOP: % needs % but only % is at the shop floor; issue more first',
                mat.component_item_id, v_need, mat.issued_qty - mat.returned_qty - mat.consumed_qty;
        END IF;
    END LOOP;
    FOR mat IN SELECT m.* FROM job_card_material m
                 JOIN job_card_operation j2 ON j2.job_card_id = m.job_card_id AND j2.operation_id = m.operation_id
                WHERE m.job_card_id = p_job AND j2.seq_no <= jo.seq_no AND NOT op_is_subcontract(m.operation_id) LOOP
        v_need := round(mat.qty_per_unit * p_qty, 3);
        IF v_need = 0 THEN
            CONTINUE;
        END IF;
        v_out := post_stock_movement(jc.company_id, jc.plant_id, p_wip, mat.component_item_id, 'CONSUME_PROD',
            v_need, 'JOB_CARD_OUTPUT', p_job, mat.job_card_material_id, gen_random_uuid(), NULL, p_user, false, NULL);
        SELECT value_amount INTO v_val FROM stock_ledger WHERE ledger_id = v_out;
        UPDATE job_card_material
           SET consumed_qty   = consumed_qty + v_need,
               consumed_value = consumed_value + v_val
         WHERE job_card_material_id = mat.job_card_material_id;
        v_total := v_total + v_val;
    END LOOP;

    SELECT item_id INTO v_item FROM production_order WHERE production_order_id = jc.production_order_id;
    PERFORM post_stock_movement(jc.company_id, jc.plant_id, p_store, v_item,
        CASE WHEN p_kind = 'REJECTED' THEN 'RECEIPT_REJECT' ELSE 'RECEIPT_SCRAP' END,
        p_qty, 'JOB_CARD_OUTPUT', p_job, NULL, gen_random_uuid(), NULL, p_user, false, v_total);

    UPDATE job_card_operation
       SET rejected_qty = rejected_qty + CASE WHEN p_kind = 'REJECTED' THEN p_qty ELSE 0 END,
           scrap_qty    = scrap_qty    + CASE WHEN p_kind = 'SCRAP'    THEN p_qty ELSE 0 END
     WHERE job_card_operation_id = jo.job_card_operation_id;
    UPDATE job_card SET pending_qty = pending_qty - p_qty WHERE job_card_id = p_job;

    INSERT INTO production_entry (job_card_id, production_order_id, entry_type, qty, reason_code, operation_id, operator_id, posting_key)
    VALUES (p_job, jc.production_order_id, p_kind, p_qty, p_reason, p_op, p_user, gen_random_uuid());

    RETURN v_total;
END;
$$ LANGUAGE plpgsql;

-- Inspection of units at an operation. Inspected units are accepted, and only accepted units can be
-- recorded as good output on an inspection-required operation. Units that fail are recorded as rejects.
CREATE OR REPLACE FUNCTION post_operation_inspection(p_job uuid, p_op uuid, p_qty numeric, p_user uuid)
RETURNS uuid AS $$
DECLARE
    jc      record;
    jo      record;
    v_avail numeric;
    v_id    uuid;
BEGIN
    IF p_qty IS NULL OR p_qty <= 0 THEN
        RAISE EXCEPTION 'quantity must be positive';
    END IF;
    SELECT company_id, plant_id, production_order_id INTO jc FROM job_card WHERE job_card_id = p_job;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'job card % not found', p_job;
    END IF;
    SELECT * INTO jo FROM job_card_operation WHERE job_card_id = p_job AND operation_id = p_op FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'NOT_ON_ROUTING: this operation is not on the job card';
    END IF;
    IF jo.status NOT IN ('RUNNING', 'PAUSED') THEN
        RAISE EXCEPTION 'OPERATION_NOT_RUNNING: this operation is %', jo.status;
    END IF;
    v_avail := op_in_qty(p_job, jo.seq_no) - jo.good_qty - jo.rejected_qty - jo.scrap_qty
               - greatest(op_inspected_total(jo.job_card_operation_id) - jo.good_qty, 0);
    IF p_qty > v_avail THEN
        RAISE EXCEPTION 'OVER_IN_QTY: only % units are waiting for inspection at this operation', v_avail;
    END IF;
    INSERT INTO inspection (company_id, plant_id, inspection_type, item_id, source_doc_type, source_doc_id,
                            inspected_qty, accepted_qty, rejected_qty, inspected_by)
    VALUES (jc.company_id, jc.plant_id, 'IN_PROCESS',
            (SELECT item_id FROM production_order WHERE production_order_id = jc.production_order_id),
            'JOB_CARD_OPERATION', jo.job_card_operation_id, p_qty, p_qty, 0, p_user)
    RETURNING inspection_id INTO v_id;
    RETURN v_id;
END;
$$ LANGUAGE plpgsql;

-- Vendor issue: send material of a sub-contract operation to the vendor store (it stays there until used or returned).
CREATE OR REPLACE FUNCTION post_vendor_issue(p_job uuid, p_op uuid, p_item uuid, p_qty numeric,
                                             p_raw uuid, p_vendor uuid, p_user uuid)
RETURNS numeric AS $$
DECLARE
    jc  record;
    jo  record;
    mat record;
    rw  record;
    v_out bigint;
    v_val numeric;
BEGIN
    IF p_qty IS NULL OR p_qty <= 0 THEN
        RAISE EXCEPTION 'quantity must be positive';
    END IF;
    SELECT company_id, plant_id, status INTO jc FROM job_card WHERE job_card_id = p_job FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'job card % not found', p_job;
    END IF;
    IF jc.status <> 'IN_PROGRESS' THEN
        RAISE EXCEPTION 'JOB_NOT_IN_PROGRESS: job card is %', jc.status;
    END IF;
    SELECT * INTO jo FROM job_card_operation WHERE job_card_id = p_job AND operation_id = p_op FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'NOT_ON_ROUTING: this operation is not on the job card';
    END IF;
    IF NOT op_is_subcontract(p_op) THEN
        RAISE EXCEPTION 'NOT_SUBCONTRACT: this operation is not a sub-contract operation';
    END IF;
    IF jo.status <> 'RUNNING' THEN
        RAISE EXCEPTION 'OPERATION_NOT_RUNNING: this operation is %', jo.status;
    END IF;
    SELECT * INTO mat FROM job_card_material WHERE job_card_id = p_job AND component_item_id = p_item AND operation_id = p_op FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'ITEM_NOT_IN_BOM: this item is not a material of this operation';
    END IF;
    SELECT kind, plant_id INTO rw FROM warehouse WHERE warehouse_id = p_raw AND company_id = jc.company_id;
    IF NOT FOUND OR rw.kind <> 'RAW' OR rw.plant_id <> jc.plant_id THEN
        RAISE EXCEPTION 'raw store must be a RAW store of the job card''s plant';
    END IF;
    SELECT kind, plant_id INTO rw FROM warehouse WHERE warehouse_id = p_vendor AND company_id = jc.company_id;
    IF NOT FOUND OR rw.kind <> 'VENDOR' OR rw.plant_id <> jc.plant_id THEN
        RAISE EXCEPTION 'vendor store must be a VENDOR store of the job card''s plant';
    END IF;

    v_out := post_stock_movement(jc.company_id, jc.plant_id, p_raw, p_item, 'TRANSFER_OUT', p_qty,
        'JOB_CARD_ISSUE', p_job, mat.job_card_material_id, gen_random_uuid(), NULL, p_user, false, NULL);
    SELECT value_amount INTO v_val FROM stock_ledger WHERE ledger_id = v_out;
    PERFORM post_stock_movement(jc.company_id, jc.plant_id, p_vendor, p_item, 'TRANSFER_IN', p_qty,
        'JOB_CARD_ISSUE', p_job, mat.job_card_material_id, gen_random_uuid(), NULL, p_user, false, v_val);

    UPDATE job_card_material
       SET issued_qty = issued_qty + p_qty,
           issued_value = issued_value + v_val,
           vendor_issued_qty = vendor_issued_qty + p_qty,
           vendor_issued_value = vendor_issued_value + v_val
     WHERE job_card_material_id = mat.job_card_material_id;
    RETURN v_val;
END;
$$ LANGUAGE plpgsql;

-- Vendor return: send unused material back from the vendor store to the RAW store.
CREATE OR REPLACE FUNCTION post_vendor_return(p_job uuid, p_item uuid, p_qty numeric,
                                              p_vendor uuid, p_raw uuid, p_user uuid)
RETURNS numeric AS $$
DECLARE
    jc  record;
    mat record;
    rw  record;
    v_at numeric;
    v_out bigint;
    v_val numeric;
BEGIN
    IF p_qty IS NULL OR p_qty <= 0 THEN
        RAISE EXCEPTION 'quantity must be positive';
    END IF;
    SELECT company_id, plant_id, status INTO jc FROM job_card WHERE job_card_id = p_job FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'job card % not found', p_job;
    END IF;
    SELECT * INTO mat FROM job_card_material
     WHERE job_card_id = p_job AND component_item_id = p_item AND op_is_subcontract(operation_id) FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'ITEM_NOT_IN_BOM: this item is not a sub-contract material of the job card';
    END IF;
    v_at := mat.vendor_issued_qty - mat.vendor_returned_qty - mat.consumed_qty;
    IF p_qty > v_at THEN
        RAISE EXCEPTION 'VENDOR_SHORT: only % is at the vendor', v_at;
    END IF;
    SELECT kind, plant_id INTO rw FROM warehouse WHERE warehouse_id = p_vendor AND company_id = jc.company_id;
    IF NOT FOUND OR rw.kind <> 'VENDOR' OR rw.plant_id <> jc.plant_id THEN
        RAISE EXCEPTION 'vendor store must be a VENDOR store of the job card''s plant';
    END IF;
    SELECT kind, plant_id INTO rw FROM warehouse WHERE warehouse_id = p_raw AND company_id = jc.company_id;
    IF NOT FOUND OR rw.kind <> 'RAW' OR rw.plant_id <> jc.plant_id THEN
        RAISE EXCEPTION 'raw store must be a RAW store of the job card''s plant';
    END IF;

    v_out := post_stock_movement(jc.company_id, jc.plant_id, p_vendor, p_item, 'TRANSFER_OUT', p_qty,
        'JOB_CARD_RETURN', p_job, mat.job_card_material_id, gen_random_uuid(), NULL, p_user, false, NULL);
    SELECT value_amount INTO v_val FROM stock_ledger WHERE ledger_id = v_out;
    PERFORM post_stock_movement(jc.company_id, jc.plant_id, p_raw, p_item, 'TRANSFER_IN', p_qty,
        'JOB_CARD_RETURN', p_job, mat.job_card_material_id, gen_random_uuid(), NULL, p_user, false, v_val);

    UPDATE job_card_material
       SET returned_qty = returned_qty + p_qty,
           returned_value = returned_value + v_val,
           vendor_returned_qty = vendor_returned_qty + p_qty,
           vendor_returned_value = vendor_returned_value + v_val
     WHERE job_card_material_id = mat.job_card_material_id;
    RETURN v_val;
END;
$$ LANGUAGE plpgsql;

-- Vendor receipt: units come back processed. Their sub-contract material is used up at the vendor
-- (consumed from the vendor store and charged to the job). The units count as good at the operation.
CREATE OR REPLACE FUNCTION post_vendor_receipt(p_job uuid, p_op uuid, p_qty numeric, p_vendor uuid, p_user uuid)
RETURNS numeric AS $$
DECLARE
    jc    record;
    jo    record;
    mat   record;
    rw    record;
    v_in  numeric;
    v_avail numeric;
    v_need numeric;
    v_at   numeric;
    v_out bigint;
    v_val numeric;
    v_total numeric := 0;
BEGIN
    IF p_qty IS NULL OR p_qty <= 0 THEN
        RAISE EXCEPTION 'quantity must be positive';
    END IF;
    SELECT company_id, plant_id, status INTO jc FROM job_card WHERE job_card_id = p_job FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'job card % not found', p_job;
    END IF;
    IF jc.status <> 'IN_PROGRESS' THEN
        RAISE EXCEPTION 'JOB_NOT_IN_PROGRESS: job card is %', jc.status;
    END IF;
    SELECT * INTO jo FROM job_card_operation WHERE job_card_id = p_job AND operation_id = p_op FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'NOT_ON_ROUTING: this operation is not on the job card';
    END IF;
    IF NOT op_is_subcontract(p_op) THEN
        RAISE EXCEPTION 'NOT_SUBCONTRACT: this operation is not a sub-contract operation';
    END IF;
    IF jo.status <> 'RUNNING' THEN
        RAISE EXCEPTION 'OPERATION_NOT_RUNNING: this operation is %', jo.status;
    END IF;
    v_in := op_in_qty(p_job, jo.seq_no);
    v_avail := v_in - jo.good_qty - jo.rejected_qty - jo.scrap_qty
               - greatest(op_inspected_total(jo.job_card_operation_id) - jo.good_qty, 0);
    IF p_qty > v_avail THEN
        RAISE EXCEPTION 'OVER_IN_QTY: only % units are available to receive at this operation', v_avail;
    END IF;
    IF EXISTS (SELECT 1 FROM operation WHERE operation_id = p_op AND inspection_required)
       AND jo.good_qty + p_qty > op_inspected_total(jo.job_card_operation_id) THEN
        RAISE EXCEPTION 'INSPECTION_REQUIRED: inspect the units before they are recorded as good';
    END IF;
    SELECT kind, plant_id INTO rw FROM warehouse WHERE warehouse_id = p_vendor AND company_id = jc.company_id;
    IF NOT FOUND OR rw.kind <> 'VENDOR' OR rw.plant_id <> jc.plant_id THEN
        RAISE EXCEPTION 'vendor store must be a VENDOR store of the job card''s plant';
    END IF;

    -- Check first, so nothing posts unless every sub-contract material is at the vendor.
    FOR mat IN SELECT * FROM job_card_material WHERE job_card_id = p_job AND operation_id = p_op FOR UPDATE LOOP
        v_need := round(mat.qty_per_unit * p_qty, 3);
        v_at := mat.vendor_issued_qty - mat.vendor_returned_qty - mat.consumed_qty;
        IF v_need > v_at THEN
            RAISE EXCEPTION 'VENDOR_SHORT: % needs % at the vendor but only % is there', mat.component_item_id, v_need, v_at;
        END IF;
    END LOOP;
    FOR mat IN SELECT * FROM job_card_material WHERE job_card_id = p_job AND operation_id = p_op LOOP
        v_need := round(mat.qty_per_unit * p_qty, 3);
        IF v_need = 0 THEN
            CONTINUE;
        END IF;
        v_out := post_stock_movement(jc.company_id, jc.plant_id, p_vendor, mat.component_item_id, 'CONSUME_PROD',
            v_need, 'JOB_CARD_OUTPUT', p_job, mat.job_card_material_id, gen_random_uuid(), NULL, p_user, false, NULL);
        SELECT value_amount INTO v_val FROM stock_ledger WHERE ledger_id = v_out;
        UPDATE job_card_material
           SET consumed_qty = consumed_qty + v_need,
               consumed_value = consumed_value + v_val
         WHERE job_card_material_id = mat.job_card_material_id;
        v_total := v_total + v_val;
    END LOOP;

    UPDATE job_card_operation SET good_qty = good_qty + p_qty WHERE job_card_operation_id = jo.job_card_operation_id;
    RETURN v_total;
END;
$$ LANGUAGE plpgsql;

COMMIT;
