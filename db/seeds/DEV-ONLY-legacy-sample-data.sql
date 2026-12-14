-- DEVELOPMENT ONLY. Sample masters for testing on the TEST company. Never run this on a company with real records.
-- Names come from the legacy screens for testing. Supplier codes follow the V sequence; customer and item codes start with DEV-.
-- Safe to run more than once: existing rows are left alone.
BEGIN;

DO $$
DECLARE
    cid uuid;
    pid uuid;
    fid uuid;
    uom_nos uuid;
    cat_raw uuid;
    sname text;
    vcode text;
    ncount integer;
BEGIN
    SELECT company_id INTO cid FROM company WHERE code = 'TEST';
    IF cid IS NULL THEN
        RAISE EXCEPTION 'company TEST not found; this seed only runs on the TEST company';
    END IF;

    INSERT INTO plant (company_id, code, name, state_code) VALUES (cid, 'P1', 'Plant 1', '33')
    ON CONFLICT (company_id, code) DO NOTHING;
    SELECT plant_id INTO pid FROM plant WHERE company_id = cid AND code = 'P1';

    INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES (cid, '2026-27', '2026-04-01', '2027-03-31')
    ON CONFLICT (company_id, code) DO NOTHING;
    SELECT fy_id INTO fid FROM financial_year WHERE company_id = cid AND code = '2026-27';

    INSERT INTO uom (company_id, code) VALUES (cid, 'NOS') ON CONFLICT (company_id, code) DO NOTHING;
    SELECT uom_id INTO uom_nos FROM uom WHERE company_id = cid AND code = 'NOS';

    INSERT INTO item_category (company_id, code, name, item_class) VALUES (cid, 'DEV-RAW', 'DEV raw material', 'RAW')
    ON CONFLICT (company_id, code) DO NOTHING;
    SELECT category_id INTO cat_raw FROM item_category WHERE company_id = cid AND code = 'DEV-RAW';

    INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES (cid, pid, 'DEV-GODOWN', 'RAW', 'DEV raw store (godown)')
    ON CONFLICT (company_id, plant_id, code) DO NOTHING;
    INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES (cid, pid, 'DEV-REJ', 'REJECTED', 'DEV rejected store')
    ON CONFLICT (company_id, plant_id, code) DO NOTHING;

    -- Suppliers take the next V code, as in production. A name that already exists is skipped.
    FOREACH sname IN ARRAY ARRAY['BESMAK COMPONENTS PVT LTD', 'AVR ENGINEERING SERVICES', 'MACRO POLYMERS',
                                 'AIRON ELECTRICALS', 'GENERAL CONNECTORS INDIA PVT.LTD'] LOOP
        IF NOT EXISTS (SELECT 1 FROM supplier WHERE company_id = cid AND lower(btrim(name)) = lower(btrim(sname))) THEN
            LOOP
                INSERT INTO master_code_counter (company_id, table_name, next_value) VALUES (cid, 'supplier', 2)
                ON CONFLICT (company_id, table_name) DO UPDATE SET next_value = master_code_counter.next_value + 1
                RETURNING next_value - 1 INTO ncount;
                vcode := 'V' || lpad(ncount::text, 4, '0');
                EXIT WHEN NOT EXISTS (SELECT 1 FROM supplier WHERE company_id = cid AND code = vcode);
            END LOOP;
            INSERT INTO supplier (company_id, code, name, state_code) VALUES (cid, vcode, sname, '33');
        END IF;
    END LOOP;

    INSERT INTO customer (company_id, code, name, state_code) VALUES
        (cid, 'DEV-PP', 'M/S PRICOL PINNACLE', '33'),
        (cid, 'DEV-PL2', 'M/S PRICOL LIMITED-PLANT 2', '33')
    ON CONFLICT (company_id, code) DO NOTHING;

    INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES
        (cid, 'DEV-186004', '(110S) 2 PIN MALE NATURAL', cat_raw, uom_nos),
        (cid, 'DEV-186025', '(110S) 2 PIN FEMALE NATURAL', cat_raw, uom_nos),
        (cid, 'DEV-186070', '(110S) 3 PIN MALE BLACK', cat_raw, uom_nos),
        (cid, 'DEV-951183A', '20/0.18 WHITE/BLUE', cat_raw, uom_nos),
        (cid, 'DEV-951232', '20/0.18 GREEN/WHITE', cat_raw, uom_nos),
        (cid, 'DEV-951483', 'IS 2465 7/0.30 DARK GREEN', cat_raw, uom_nos),
        (cid, 'DEV-CRPMH', 'CRP - (250S) MH CONNECTOR', cat_raw, uom_nos),
        (cid, 'DEV-CRPF2', 'CRP - (250S) 2 PIN FEMALE (MH)', cat_raw, uom_nos)
    ON CONFLICT (company_id, code) DO NOTHING;
END $$;

COMMIT;
