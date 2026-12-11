-- TForge migration 010: shop-floor issues are not capped at the BOM requirement.
-- Material at the shop floor is tracked per job line: issued - returned - consumed.
-- Unused material is returned to WIP -> RAW at the value the stores carry it at.

BEGIN;

ALTER TABLE job_card_material ADD COLUMN returned_qty   numeric(18,3) NOT NULL DEFAULT 0 CHECK (returned_qty >= 0);
ALTER TABLE job_card_material ADD COLUMN returned_value numeric(18,2) NOT NULL DEFAULT 0 CHECK (returned_value >= 0);
ALTER TABLE job_card_material ADD COLUMN consumed_value numeric(18,2) NOT NULL DEFAULT 0 CHECK (consumed_value >= 0);

INSERT INTO permission (code, module, action) VALUES ('PRODUCTION.RETURN', 'PRODUCTION', 'RETURN')
ON CONFLICT (code) DO NOTHING;

-- Issue: no cap at the BOM requirement (coils are issued whole). Other checks stay.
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
     WHERE job_card_id = p_job ORDER BY entered_at DESC, production_entry_id DESC LIMIT 1;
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

-- Return of unused material from the shop floor. Allowed while the job is in progress or completed.
-- Cannot return more than is outstanding on that job line (issued - returned - consumed).
CREATE FUNCTION post_shop_return(p_job uuid, p_wip uuid, p_raw uuid, p_item uuid, p_qty numeric, p_user uuid)
RETURNS numeric AS $$
DECLARE
    jc          record;
    mat         record;
    rw          record;
    v_outstanding numeric;
    v_out       bigint;
    v_val       numeric;
BEGIN
    SELECT company_id, plant_id, status INTO jc FROM job_card WHERE job_card_id = p_job FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'job card % not found', p_job;
    END IF;
    IF jc.status NOT IN ('IN_PROGRESS', 'COMPLETED') THEN
        RAISE EXCEPTION 'JOB_NOT_OPEN: returns are allowed while the job is in progress or completed (job is %)', jc.status;
    END IF;

    SELECT * INTO mat FROM job_card_material
     WHERE job_card_id = p_job AND component_item_id = p_item FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'ITEM_NOT_IN_BOM: this item is not a material of the job card';
    END IF;

    v_outstanding := mat.issued_qty - mat.returned_qty - mat.consumed_qty;
    IF p_qty > v_outstanding THEN
        RAISE EXCEPTION 'RETURN_EXCEEDS_ISSUED: only % is outstanding on this job for this item', v_outstanding;
    END IF;

    SELECT kind, plant_id INTO rw FROM warehouse WHERE warehouse_id = p_wip AND company_id = jc.company_id;
    IF NOT FOUND OR rw.kind <> 'WIP' OR rw.plant_id <> jc.plant_id THEN
        RAISE EXCEPTION 'WIP store must be a WIP store of the job card''s plant';
    END IF;
    SELECT kind, plant_id INTO rw FROM warehouse WHERE warehouse_id = p_raw AND company_id = jc.company_id;
    IF NOT FOUND OR rw.kind <> 'RAW' OR rw.plant_id <> jc.plant_id THEN
        RAISE EXCEPTION 'raw store must be a RAW store of the job card''s plant';
    END IF;

    -- The goods leave WIP at the value WIP carries them at, and arrive in RAW at that same value.
    v_out := post_stock_movement(jc.company_id, jc.plant_id, p_wip, p_item, 'TRANSFER_OUT', p_qty,
        'JOB_CARD_RETURN', p_job, mat.job_card_material_id, gen_random_uuid(), NULL, p_user, false, NULL);
    SELECT value_amount INTO v_val FROM stock_ledger WHERE ledger_id = v_out;

    PERFORM post_stock_movement(jc.company_id, jc.plant_id, p_raw, p_item, 'TRANSFER_IN', p_qty,
        'JOB_CARD_RETURN', p_job, mat.job_card_material_id, gen_random_uuid(), NULL, p_user, false, v_val);

    UPDATE job_card_material
       SET returned_qty   = returned_qty + p_qty,
           returned_value = returned_value + v_val
     WHERE job_card_material_id = mat.job_card_material_id;

    RETURN v_val;
END;
$$ LANGUAGE plpgsql;

COMMIT;
