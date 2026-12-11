-- TForge migration 013: running state comes only from status entries (START, PAUSE, RESUME, COMPLETE).
-- Production output entries (PRODUCED, REJECTED, SCRAP) no longer change whether the process is running.
-- Also carries the latest post_shop_issue (no BOM cap, per migration 010).
BEGIN;

CREATE OR REPLACE FUNCTION post_shop_issue(p_job uuid, p_raw uuid, p_wip uuid, p_item uuid, p_qty numeric, p_user uuid)
RETURNS numeric AS $$
DECLARE
    jc         record;
    mat        record;
    last_entry text;
    rw         record;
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

CREATE OR REPLACE FUNCTION post_production_output(p_job uuid, p_type text, p_qty numeric,
                                       p_wip uuid, p_fg uuid, p_user uuid)
RETURNS numeric AS $$
DECLARE
    jc         record;
    last_entry text;
    po         record;
    mat        record;
    rw         record;
    v_need     numeric;
    v_outstanding numeric;
    v_out      bigint;
    v_val      numeric;
    v_total    numeric := 0;
    v_fg_ledger bigint;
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
        FOR mat IN SELECT * FROM job_card_material WHERE job_card_id = p_job FOR UPDATE LOOP
            v_need := round(mat.qty_per_unit * p_qty, 3);
            v_outstanding := mat.issued_qty - mat.returned_qty - mat.consumed_qty;
            IF v_need > v_outstanding THEN
                RAISE EXCEPTION 'MATERIAL_SHORT_AT_SHOP: % needs % but only % is at the shop floor; issue more first',
                    mat.component_item_id, v_need, v_outstanding;
            END IF;
        END LOOP;

        FOR mat IN SELECT * FROM job_card_material WHERE job_card_id = p_job LOOP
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
    END IF;

    INSERT INTO production_entry (job_card_id, production_order_id, entry_type, qty, operator_id, posting_key)
    VALUES (p_job, jc.production_order_id, p_type, p_qty, p_user, gen_random_uuid());

    RETURN v_total;
END;
$$ LANGUAGE plpgsql;

COMMIT;
