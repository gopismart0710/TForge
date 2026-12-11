// Shop-floor issue tests (migration 009): issues only against a job card whose process is running.
// Job: 500 units of a finished item; BOM needs 3 per unit of a component, so 1,500 are required.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
let c: pg.Client;

before(async () => {
  c = new pg.Client({ connectionString: CONN });
  await c.connect();
});
after(async () => {
  await c.end();
});

interface Job { company: string; plant: string; raw: string; wip: string; comp: string; job: string; user: string; matLine: string }

async function setup(): Promise<Job> {
  const tag = randomUUID().slice(0, 8);
  const company = (await c.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Shop Co','33') RETURNING company_id`, [`SH-${tag}`])).rows[0].company_id as string;
  const plant = (await c.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id as string;
  const fy = (await c.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [company])).rows[0].fy_id as string;
  const uom = (await c.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id as string;
  const cat = (await c.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id as string;
  const fg = (await c.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'FG-1','Finished',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id as string;
  const comp = (await c.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-1','Component',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id as string;
  const raw = (await c.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'RAW','RAW','Raw') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id as string;
  const wip = (await c.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'WIP','WIP','WIP') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id as string;
  const user = (await c.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'shop','Shop','x') RETURNING user_id`, [company])).rows[0].user_id as string;

  const bomId = (await c.query(`INSERT INTO bom_header (company_id,parent_item_id) VALUES ($1,$2) RETURNING bom_id`, [company, fg])).rows[0].bom_id as string;
  const bomVer = (await c.query(`INSERT INTO bom_version (bom_id,revision,status) VALUES ($1,1,'DRAFT') RETURNING bom_version_id`, [bomId])).rows[0].bom_version_id as string;
  const po = (await c.query(
    `INSERT INTO production_order (company_id,plant_id,fy_id,doc_number,doc_date,item_id,bom_version_id,planned_qty,status)
     VALUES ($1,$2,$3,'PO/1','2026-12-11',$4,$5,500,'APPROVED') RETURNING production_order_id`,
    [company, plant, fy, fg, bomVer])).rows[0].production_order_id as string;
  const job = (await c.query(
    `INSERT INTO job_card (company_id,plant_id,fy_id,doc_number,production_order_id,bom_version_id,qty,pending_qty,status)
     VALUES ($1,$2,$3,'JC/1',$4,$5,500,500,'IN_PROGRESS') RETURNING job_card_id`,
    [company, plant, fy, po, bomVer])).rows[0].job_card_id as string;
  const matLine = (await c.query(
    `INSERT INTO job_card_material (job_card_id,component_item_id,uom_id,qty_per_unit,required_qty)
     VALUES ($1,$2,$3,3,1500) RETURNING job_card_material_id`, [job, comp, uom])).rows[0].job_card_material_id as string;

  // Opening stock: 3,000 units at 2.00 = 6,000.00 in the raw store.
  await c.query(`SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',3000,'RECEIPT',gen_random_uuid(),NULL,gen_random_uuid(),NULL,$5,false,6000)`,
    [company, plant, raw, comp, user]);
  return { company, plant, raw, wip, comp, job, user, matLine };
}

async function entry(j: Job, type: "START" | "PAUSE" | "RESUME" | "COMPLETE"): Promise<void> {
  const po = (await c.query(`SELECT production_order_id FROM job_card WHERE job_card_id=$1`, [j.job])).rows[0].production_order_id;
  await c.query(`INSERT INTO production_entry (job_card_id,production_order_id,entry_type,operator_id,posting_key) VALUES ($1,$2,$3,$4,gen_random_uuid())`,
    [j.job, po, type, j.user]);
}

function issue(j: Job, qty: string) {
  return c.query(`SELECT post_shop_issue($1,$2,$3,$4,$5::numeric,$6)::text AS v`, [j.job, j.raw, j.wip, j.comp, qty, j.user]);
}

async function onHand(warehouse: string, item: string) {
  const r = await c.query(`SELECT on_hand_qty::text AS q, value_amount::text AS v FROM stock_balance WHERE warehouse_id=$1 AND item_id=$2`, [warehouse, item]);
  return r.rows[0] ?? { q: "0", v: "0" };
}

test("no issue before the process has started (no START entry)", async () => {
  const j = await setup();
  await assert.rejects(issue(j, "100"), /PROCESS_NOT_RUNNING/);
});

test("issue while running: 300 of 1,500 moves raw to WIP at 600.00 and is recorded on the job line", async () => {
  const j = await setup();
  await entry(j, "START");
  const v = await issue(j, "300");
  assert.equal(v.rows[0].v, "600.00");
  assert.equal((await onHand(j.raw, j.comp)).q, "2700.000");
  assert.equal((await onHand(j.wip, j.comp)).v, "600.00");
  const line = (await c.query(`SELECT issued_qty::text AS q, issued_value::text AS v FROM job_card_material WHERE job_card_material_id=$1`, [j.matLine])).rows[0];
  assert.equal(line.q, "300.000");
  assert.equal(line.v, "600.00");
});

test("no issue while paused; allowed again after RESUME", async () => {
  const j = await setup();
  await entry(j, "START");
  await entry(j, "PAUSE");
  await assert.rejects(issue(j, "10"), /PROCESS_NOT_RUNNING: the last entry for this job card is PAUSE/);
  await entry(j, "RESUME");
  await issue(j, "10");
  assert.equal((await onHand(j.wip, j.comp)).q, "10.000");
});

test("issue beyond the BOM requirement is allowed: 1,600 issued against 1,500 required", async () => {
  const j = await setup();
  await entry(j, "START");
  await issue(j, "1600");
  const line = (await c.query(`SELECT issued_qty::text AS q, required_qty::text AS r FROM job_card_material WHERE job_card_material_id=$1`, [j.matLine])).rows[0];
  assert.equal(line.q, "1600.000");
  assert.equal(line.r, "1500.000");
});

test("return after completion: 100 unused comes back to RAW at its value; the job line is reduced", async () => {
  const j = await setup();
  await entry(j, "START");
  await issue(j, "500");
  await c.query(`UPDATE job_card SET status='COMPLETED' WHERE job_card_id=$1`, [j.job]);
  const r = await c.query(`SELECT post_shop_return($1,$2,$3,$4,100,$5)::text AS v`, [j.job, j.wip, j.raw, j.comp, j.user]);
  assert.equal(r.rows[0].v, "200.00");
  assert.equal((await onHand(j.raw, j.comp)).q, "2600.000");
  assert.equal((await onHand(j.wip, j.comp)).q, "400.000");
  const line = (await c.query(`SELECT returned_qty::text AS q, returned_value::text AS v FROM job_card_material WHERE job_card_material_id=$1`, [j.matLine])).rows[0];
  assert.equal(line.q, "100.000");
  assert.equal(line.v, "200.00");
  assert.equal((await c.query(`SELECT * FROM reconcile_value($1)`, [j.company])).rowCount, 0);
});

test("return cannot exceed what is outstanding on the job line (RETURN_EXCEEDS_ISSUED)", async () => {
  const j = await setup();
  await entry(j, "START");
  await issue(j, "300");
  await assert.rejects(c.query(`SELECT post_shop_return($1,$2,$3,$4,301,$5)`, [j.job, j.wip, j.raw, j.comp, j.user]), /RETURN_EXCEEDS_ISSUED/);
});

test("return is refused on a cancelled job (JOB_NOT_OPEN)", async () => {
  const j = await setup();
  await entry(j, "START");
  await issue(j, "100");
  await c.query(`UPDATE job_card SET status='CANCELLED' WHERE job_card_id=$1`, [j.job]);
  await assert.rejects(c.query(`SELECT post_shop_return($1,$2,$3,$4,1,$5)`, [j.job, j.wip, j.raw, j.comp, j.user]), /JOB_NOT_OPEN/);
});

test("an item that is not a material of the job card is refused (ITEM_NOT_IN_BOM)", async () => {
  const j = await setup();
  await entry(j, "START");
  const other = (await c.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id)
    SELECT company_id,'RM-9','Other',category_id,base_uom_id FROM item WHERE item_id=$1 RETURNING item_id`, [j.comp])).rows[0].item_id;
  await assert.rejects(c.query(`SELECT post_shop_issue($1,$2,$3,$4,1,$5)`, [j.job, j.raw, j.wip, other, j.user]), /ITEM_NOT_IN_BOM/);
});

test("no issue to a job card that is not in progress", async () => {
  const j = await setup();
  await entry(j, "START");
  await c.query(`UPDATE job_card SET status='COMPLETED' WHERE job_card_id=$1`, [j.job]);
  await assert.rejects(issue(j, "1"), /JOB_NOT_IN_PROGRESS/);
});

test("valuation stays consistent: raw plus WIP keeps the 6,000.00 opening value after issues", async () => {
  const j = await setup();
  await entry(j, "START");
  await issue(j, "300");
  await issue(j, "700");
  const raw = await onHand(j.raw, j.comp);
  const wip = await onHand(j.wip, j.comp);
  assert.equal(Number(raw.v) + Number(wip.v), 6000);
  const diff = await c.query(`SELECT * FROM reconcile_value($1)`, [j.company]);
  assert.equal(diff.rowCount, 0);
});
