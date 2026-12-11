// Release and production output tests (migration 012).
// Job: 500 units; BOM 3 per unit. Opening stock 3,000 at 2.00 (6,000.00). Issued 500 (1,000.00) to the shop floor.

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

interface Job { company: string; plant: string; raw: string; wip: string; fg: string; comp: string; job: string; user: string; po: string }

async function setup(opts: { issue?: boolean; release?: boolean } = {}): Promise<Job> {
  const tag = randomUUID().slice(0, 8);
  const company = (await c.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Out Co','33') RETURNING company_id`, [`OU-${tag}`])).rows[0].company_id as string;
  const plant = (await c.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id as string;
  const fy = (await c.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [company])).rows[0].fy_id as string;
  const uom = (await c.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id as string;
  const cat = (await c.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id as string;
  const fg = (await c.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'FG-1','Finished',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id as string;
  const comp = (await c.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-1','Component',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id as string;
  const raw = (await c.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'RAW','RAW','Raw') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id as string;
  const wip = (await c.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'WIP','WIP','WIP') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id as string;
  const fgWh = (await c.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'FG','FINISHED','FG') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id as string;
  const user = (await c.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'op','Operator','x') RETURNING user_id`, [company])).rows[0].user_id as string;
  const bomId = (await c.query(`INSERT INTO bom_header (company_id,parent_item_id) VALUES ($1,$2) RETURNING bom_id`, [company, fg])).rows[0].bom_id as string;
  const ver = (await c.query(`INSERT INTO bom_version (bom_id,revision,status) VALUES ($1,1,'DRAFT') RETURNING bom_version_id`, [bomId])).rows[0].bom_version_id as string;
  const po = (await c.query(`INSERT INTO production_order (company_id,plant_id,fy_id,doc_number,doc_date,item_id,bom_version_id,planned_qty,status)
     VALUES ($1,$2,$3,'PO/1','2026-12-11',$4,$5,500,'APPROVED') RETURNING production_order_id`, [company, plant, fy, fg, ver])).rows[0].production_order_id as string;
  const job = (await c.query(`INSERT INTO job_card (company_id,plant_id,fy_id,doc_number,production_order_id,bom_version_id,qty,pending_qty,status)
     VALUES ($1,$2,$3,'JC/1',$4,$5,500,500,'DRAFT') RETURNING job_card_id`, [company, plant, fy, po, ver])).rows[0].job_card_id as string;
  await c.query(`INSERT INTO job_card_material (job_card_id,component_item_id,uom_id,qty_per_unit,required_qty) VALUES ($1,$2,$3,3,1500)`, [job, comp, uom]);
  await c.query(`SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',3000,'RECEIPT',gen_random_uuid(),NULL,gen_random_uuid(),NULL,$5,false,6000)`,
    [company, plant, raw, comp, user]);
  const w: Job = { company, plant, raw, wip, fg: fgWh, comp, job, user, po };
  if (opts.release === false) return w;
  await c.query(`SELECT release_job($1,$2)`, [job, user]);
  await c.query(`SELECT post_production_entry($1,'START',$2)`, [job, user]);
  if (opts.issue !== false) {
    await c.query(`SELECT post_shop_issue($1,$2,$3,$4,500,$5)`, [job, raw, wip, comp, user]);
  }
  return w;
}

function produce(w: Job, type: string, qty: string) {
  return c.query(`SELECT post_production_output($1,$2,$3::numeric,$4,$5,$6)::text AS v`, [w.job, type, qty, w.wip, w.fg, w.user]);
}

async function onHand(warehouse: string, item: string) {
  const r = await c.query(`SELECT on_hand_qty::text AS q, value_amount::text AS v FROM stock_balance WHERE warehouse_id=$1 AND item_id=$2`, [warehouse, item]);
  return r.rows[0] ?? { q: "0", v: "0" };
}

test("release: a draft job with materials is released; releasing again is refused", async () => {
  const w = await setup({ issue: false, release: false });
  const st = async () => (await c.query(`SELECT status FROM job_card WHERE job_card_id=$1`, [w.job])).rows[0].status;
  assert.equal(await st(), "DRAFT");
  await c.query(`SELECT release_job($1,$2)`, [w.job, w.user]);
  assert.equal(await st(), "RELEASED");
  await assert.rejects(c.query(`SELECT release_job($1,$2)`, [w.job, w.user]), /JOB_NOT_DRAFT/);
});

test("release: a job with no materials cannot be released", async () => {
  const w = await setup({ issue: false, release: false });
  await c.query(`DELETE FROM job_card_material WHERE job_card_id=$1`, [w.job]);
  await assert.rejects(c.query(`SELECT release_job($1,$2)`, [w.job, w.user]), /NO_MATERIALS/);
});

test("produce 100: 300 consumed at 2.00 (600.00) and the finished goods come in at 600.00", async () => {
  const w = await setup();
  const r = await produce(w, "PRODUCED", "100");
  assert.equal(r.rows[0].v, "600.00");
  assert.equal((await onHand(w.fg, w.fg === w.fg ? (await c.query(`SELECT fg_item FROM (SELECT (SELECT item_id FROM production_order WHERE production_order_id=$1) AS fg_item) x`, [w.po])).rows[0].fg_item : "")).v, "600.00");
  const line = (await c.query(`SELECT consumed_qty::text AS q, consumed_value::text AS v, issued_qty::text AS i FROM job_card_material WHERE job_card_id=$1`, [w.job])).rows[0];
  assert.equal(line.q, "300.000");
  assert.equal(line.v, "600.00");
  const j = (await c.query(`SELECT pending_qty::text AS p FROM job_card WHERE job_card_id=$1`, [w.job])).rows[0];
  assert.equal(j.p, "400.000");
  assert.equal((await c.query(`SELECT * FROM reconcile_value($1)`, [w.company])).rowCount, 0);
});

test("produce refused when the shop floor does not hold enough material (MATERIAL_SHORT_AT_SHOP); nothing is posted", async () => {
  const w = await setup({ issue: false });
  await c.query(`SELECT post_shop_issue($1,$2,$3,$4,100,$5)`, [w.job, w.raw, w.wip, w.comp, w.user]);
  await assert.rejects(produce(w, "PRODUCED", "50"), /MATERIAL_SHORT_AT_SHOP/);
  const line = (await c.query(`SELECT consumed_qty::text AS q FROM job_card_material WHERE job_card_id=$1`, [w.job])).rows[0];
  assert.equal(line.q, "0.000");
  const pending = (await c.query(`SELECT pending_qty::text AS p FROM job_card WHERE job_card_id=$1`, [w.job])).rows[0];
  assert.equal(pending.p, "500.000");
});

test("produce refused beyond the pending quantity (OVER_PRODUCED)", async () => {
  const w = await setup();
  await assert.rejects(produce(w, "PRODUCED", "501"), /OVER_PRODUCED/);
});

test("rejected and scrap are recorded as entries; no stock moves", async () => {
  const w = await setup();
  const before = await onHand(w.wip, w.comp);
  await produce(w, "REJECTED", "5");
  await produce(w, "SCRAP", "2");
  const after = await onHand(w.wip, w.comp);
  assert.equal(after.q, before.q);
  assert.equal(after.v, before.v);
  const n = await c.query(`SELECT count(*)::int AS n FROM production_entry WHERE job_card_id=$1 AND entry_type IN ('REJECTED','SCRAP')`, [w.job]);
  assert.equal(n.rows[0].n, 2);
});

test("produce is refused unless the process is running (PROCESS_NOT_RUNNING)", async () => {
  const w = await setup();
  await c.query(`SELECT post_production_entry($1,'PAUSE',$2)`, [w.job, w.user]);
  await assert.rejects(produce(w, "PRODUCED", "10"), /PROCESS_NOT_RUNNING/);
});
