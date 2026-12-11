-- TForge migration 011: job card status changes from the shop floor.
-- RELEASED --START--> IN_PROGRESS --PAUSE/RESUME--> IN_PROGRESS --COMPLETE--> COMPLETED
-- Every change is a production entry, so the job's history is kept.

BEGIN;

INSERT INTO permission (code, module, action) VALUES
    ('PRODUCTION.VIEW',  'PRODUCTION', 'VIEW'),
    ('PRODUCTION.ENTRY', 'PRODUCTION', 'ENTRY')
ON CONFLICT (code) DO NOTHING;

CREATE FUNCTION post_production_entry(p_job uuid, p_type text, p_user uuid)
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
     WHERE job_card_id = p_job ORDER BY entered_at DESC, production_entry_id DESC LIMIT 1;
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

COMMIT;
