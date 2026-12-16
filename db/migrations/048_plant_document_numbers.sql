-- Stage 7 step 1: document numbers must not collide between plants.
-- Each plant has its own sequence, but numbers were built without the plant, so two plants could both
-- issue ADJ/2026-27/0001 and the second save would fail the company-wide unique rule.
-- Once a company has more than one active plant, numbers carry the plant code as a prefix (P1-ADJ/2026-27/0001).
-- Companies with one plant keep the numbers they already have.
BEGIN;

CREATE OR REPLACE FUNCTION next_doc_number(
    p_company uuid, p_plant uuid, p_fy uuid, p_doc_type text, p_default_prefix text DEFAULT NULL
) RETURNS text AS $$
DECLARE
    v_prefix text;
    v_value  bigint;
    v_fy     text;
    v_plant_code text;
    v_multi  boolean;
BEGIN
    SELECT code INTO v_fy FROM financial_year
     WHERE fy_id = p_fy AND company_id = p_company;
    IF v_fy IS NULL THEN
        RAISE EXCEPTION 'financial year % not found for company %', p_fy, p_company;
    END IF;

    -- Create the sequence row on first use, then lock it.
    INSERT INTO document_sequence (company_id, plant_id, fy_id, doc_type, prefix, next_value)
    VALUES (p_company, p_plant, p_fy, p_doc_type, COALESCE(p_default_prefix, p_doc_type), 1)
    ON CONFLICT (company_id, plant_id, fy_id, doc_type) DO NOTHING;

    UPDATE document_sequence
       SET next_value = next_value + 1
     WHERE company_id = p_company AND plant_id = p_plant
       AND fy_id = p_fy AND doc_type = p_doc_type
     RETURNING prefix, next_value - 1 INTO v_prefix, v_value;

    SELECT count(*) > 1 INTO v_multi FROM plant WHERE company_id = p_company AND is_active;
    IF v_multi THEN
        SELECT code INTO v_plant_code FROM plant WHERE plant_id = p_plant;
        v_prefix := v_plant_code || '-' || v_prefix;
    END IF;

    RETURN v_prefix || '/' || v_fy || '/' || lpad(v_value::text, 4, '0');
END;
$$ LANGUAGE plpgsql;

COMMIT;
