-- DEV ONLY: mock item categories for company TEST, one per item class. Codes start with DEV- so they are easy to replace.
-- Safe to run more than once.
DO $$
DECLARE
    cid uuid;
BEGIN
    SELECT company_id INTO cid FROM company WHERE code = 'TEST';
    IF cid IS NULL THEN
        RAISE EXCEPTION 'company TEST not found; create it before running this seed';
    END IF;
    INSERT INTO item_category (company_id, code, name, item_class) VALUES
        (cid, 'DEV-RM',   'Raw material',          'RAW'),
        (cid, 'DEV-SFG',  'Semi finished goods',   'SEMI_FINISHED'),
        (cid, 'DEV-FG',   'Finished goods',        'FINISHED'),
        (cid, 'DEV-CON',  'Consumables',           'CONSUMABLE'),
        (cid, 'DEV-TOOL', 'Tools',                 'TOOL'),
        (cid, 'DEV-PKG',  'Packing material',      'PACKING'),
        (cid, 'DEV-SVC',  'Services',              'SERVICE'),
        (cid, 'DEV-SCR',  'Scrap',                 'SCRAP')
    ON CONFLICT (company_id, code) DO NOTHING;
END $$;
