-- DEV ONLY: 15 placeholder approval roles for company TEST, until the real role list is given.
-- Codes start with DEV-ROLE so they are easy to find and replace. Safe to run more than once.
DO $$
DECLARE
    cid uuid;
    n integer;
BEGIN
    SELECT company_id INTO cid FROM company WHERE code = 'TEST';
    IF cid IS NULL THEN
        RAISE EXCEPTION 'company TEST not found; create it before running this seed';
    END IF;
    FOR n IN 1..15 LOOP
        INSERT INTO role (company_id, code, name)
        VALUES (cid, 'DEV-ROLE-' || lpad(n::text, 2, '0'), 'Mock Role ' || lpad(n::text, 2, '0'))
        ON CONFLICT (company_id, code) DO NOTHING;
    END LOOP;
END $$;
