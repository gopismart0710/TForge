-- Adds the newest demo data to an existing demo company: the Machining and Assembly processes, a route for HV-100
-- (machine the steel rods in U1, then assemble with the bearing), and a reserve of 30 HV-100 in finished goods.
-- Safe to run more than once: each part is added only if it is missing.
-- Run with the company code:  psql ... -v code=DEMO -f scripts/demo-data-update.sql
\set ON_ERROR_STOP on
BEGIN;

INSERT INTO operation (company_id, code, name)
SELECT c.company_id, 'MCH', 'Machining' FROM company c
 WHERE c.code = :'code' AND NOT EXISTS (SELECT 1 FROM operation o WHERE o.company_id = c.company_id AND o.code = 'MCH');

INSERT INTO operation (company_id, code, name)
SELECT c.company_id, 'ASM', 'Assembly' FROM company c
 WHERE c.code = :'code' AND NOT EXISTS (SELECT 1 FROM operation o WHERE o.company_id = c.company_id AND o.code = 'ASM');

CREATE TEMP TABLE d AS
SELECT c.company_id,
       (SELECT plant_id FROM plant WHERE company_id = c.company_id AND code = 'U1') AS plant_id,
       (SELECT item_id FROM item WHERE company_id = c.company_id AND code = 'HV-100') AS hv,
       (SELECT item_id FROM item WHERE company_id = c.company_id AND code = 'STL-ROD') AS rod,
       (SELECT item_id FROM item WHERE company_id = c.company_id AND code = 'BRG-6204') AS brg,
       (SELECT operation_id FROM operation WHERE company_id = c.company_id AND code = 'MCH') AS mch,
       (SELECT operation_id FROM operation WHERE company_id = c.company_id AND code = 'ASM') AS asm
  FROM company c WHERE c.code = :'code';

INSERT INTO route_header (company_id, item_id, code, name)
SELECT company_id, hv, 'R1', 'Standard: machine then assemble' FROM d
 WHERE NOT EXISTS (SELECT 1 FROM route_header rh WHERE rh.company_id = d.company_id AND rh.item_id = d.hv AND rh.code = 'R1');

INSERT INTO route_step (route_id, step_no, operation_id, plant_id, output_item_id)
SELECT rh.route_id, v.step_no, CASE v.step_no WHEN 1 THEN d.mch ELSE d.asm END, d.plant_id,
       CASE v.step_no WHEN 2 THEN d.hv END
  FROM route_header rh
  JOIN d ON rh.company_id = d.company_id AND rh.item_id = d.hv
  CROSS JOIN (VALUES (1), (2)) AS v(step_no)
 WHERE rh.code = 'R1' AND NOT EXISTS (SELECT 1 FROM route_step rs WHERE rs.route_id = rh.route_id);

WITH s AS (
  SELECT rs.route_step_id, rs.step_no FROM route_step rs
    JOIN route_header rh ON rh.route_id = rs.route_id
    JOIN d ON rh.company_id = d.company_id AND rh.item_id = d.hv
   WHERE rh.code = 'R1' AND NOT EXISTS (SELECT 1 FROM route_step_input x WHERE x.route_step_id = rs.route_step_id)
), ins AS (
  SELECT s.route_step_id, CASE WHEN s.step_no = 1 THEN d.rod ELSE d.brg END AS comp, CASE WHEN s.step_no = 1 THEN 2 ELSE 1 END AS qty
    FROM s CROSS JOIN d
)
INSERT INTO route_step_input (route_step_id, component_item_id, uom_id, qty_per_unit)
SELECT ins.route_step_id, ins.comp, it.base_uom_id, ins.qty FROM ins JOIN item it ON it.item_id = ins.comp;

INSERT INTO production_reserve_target (company_id, item_id, target_qty)
SELECT company_id, hv, 30 FROM d
ON CONFLICT (company_id, item_id) DO NOTHING;

COMMIT;

SELECT rh.code AS route, i.code AS product, rs.step_no, o.code AS process, p.code AS plant,
       COALESCE(oi.code, '(product itself)') AS makes, c.code AS material, rsi.qty_per_unit::text AS per_unit
  FROM company co
  JOIN route_header rh ON rh.company_id = co.company_id
  JOIN item i ON i.item_id = rh.item_id
  JOIN route_step rs ON rs.route_id = rh.route_id
  JOIN operation o ON o.operation_id = rs.operation_id
  JOIN plant p ON p.plant_id = rs.plant_id
  LEFT JOIN item oi ON oi.item_id = rs.output_item_id
  LEFT JOIN route_step_input rsi ON rsi.route_step_id = rs.route_step_id
  LEFT JOIN item c ON c.item_id = rsi.component_item_id
 WHERE co.code = :'code'
 ORDER BY rh.code, rs.step_no, c.code;
