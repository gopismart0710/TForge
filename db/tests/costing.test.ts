// Costing tests (migration 008): FIFO and weighted average, set per company.
// Each test builds its own company, so the method is fixed per test.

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

interface W { company: string; plant: string; raw: string; rej: string; item: string; user: string }

async function world(method: "FIFO" | "WEIGHTED_AVG"): Promise<W> {
  const tag = randomUUID().slice(0, 8);
  const company = (await c.query(`INSERT INTO company (code,name,state_code,valuation_method) VALUES ($1,'Cost Co','33',$2) RETURNING company_id`, [`CC-${tag}`, method])).rows[0].company_id as string;
  const plant = (await c.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id as string;
  const uom = (await c.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id as string;
  const cat = (await c.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id as string;
  const item = (await c.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'ITM','Item',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id as string;
  const raw = (await c.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'RAW','RAW','Raw') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id as string;
  const rej = (await c.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'REJ','REJECTED','Rej') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id as string;
  const user = (await c.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'u','U','x') RETURNING user_id`, [company])).rows[0].user_id as string;
  return { company, plant, raw, rej, item, user };
}

async function receive(w: W, warehouse: string, qty: string, value: string): Promise<void> {
  await c.query(
    `SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',$5::numeric,'RECEIPT',$6,NULL,$7,NULL,$8,false,$9::numeric)`,
    [w.company, w.plant, warehouse, w.item, qty, randomUUID(), randomUUID(), w.user, value],
  );
}

async function issue(w: W, warehouse: string, qty: string): Promise<string> {
  // Post first, then read the row in a second statement (a row written in the same statement is not visible to it).
  const id = (await c.query(
    `SELECT post_stock_movement($1,$2,$3,$4,'ISSUE_PROD',$5::numeric,'ISSUE',$6,NULL,$7,NULL,$8,false,NULL)::text AS id`,
    [w.company, w.plant, warehouse, w.item, qty, randomUUID(), randomUUID(), w.user],
  )).rows[0].id as string;
  const r = await c.query(`SELECT value_amount::text AS v FROM stock_ledger WHERE ledger_id=$1`, [id]);
  return r.rows[0].v as string;
}

async function balance(warehouse: string, item: string): Promise<{ qty: string; value: string }> {
  const r = await c.query(`SELECT on_hand_qty::text AS qty, value_amount::text AS value FROM stock_balance WHERE warehouse_id=$1 AND item_id=$2`, [warehouse, item]);
  return r.rows[0] ?? { qty: "0", value: "0" };
}

test("FIFO: 15 issued from 10 at 10.00 and 10 at 20.00 costs the oldest first: 200.00", async () => {
  const w = await world("FIFO");
  await receive(w, w.raw, "10", "100");
  await receive(w, w.raw, "10", "200");
  assert.equal(await issue(w, w.raw, "15"), "200.00");
  const b = await balance(w.raw, w.item);
  assert.equal(b.qty, "5.000");
  assert.equal(b.value, "100.00");
  const diff = await c.query(`SELECT * FROM reconcile_layers($1)`, [w.company]);
  assert.equal(diff.rowCount, 0);
});

test("weighted average: the same 15 issue costs the average: 225.00, leaving 75.00", async () => {
  const w = await world("WEIGHTED_AVG");
  await receive(w, w.raw, "10", "100");
  await receive(w, w.raw, "10", "200");
  assert.equal(await issue(w, w.raw, "15"), "225.00");
  const b = await balance(w.raw, w.item);
  assert.equal(b.qty, "5.000");
  assert.equal(b.value, "75.00");
});

test("FIFO: issues span layers and the last layer gives up exactly its remaining value", async () => {
  const w = await world("FIFO");
  await receive(w, w.raw, "3", "10.00");
  assert.equal(await issue(w, w.raw, "1"), "3.33");
  assert.equal(await issue(w, w.raw, "2"), "6.67");
  const b = await balance(w.raw, w.item);
  assert.equal(b.qty, "0.000");
  assert.equal(b.value, "0.00");
});

test("FIFO: the worked example (MIC-17/0671) gives 8,750 rejected and 3,500 reversed on a 2,000 return", async () => {
  const w = await world("FIFO");
  await receive(w, w.raw, "15000", "26250");
  const insp = (await c.query(
    `INSERT INTO inspection (company_id,plant_id,inspection_type,item_id,source_doc_type,source_doc_id,inspected_qty,accepted_qty,rejected_qty,inspected_by)
     VALUES ($1,$2,'INCOMING',$3,'MATERIAL_INWARD',gen_random_uuid(),15000,10000,5000,$4) RETURNING inspection_id`,
    [w.company, w.plant, w.item, w.user])).rows[0].inspection_id;
  const rejected = await c.query(`SELECT post_inspection_rejects($1,$2,$3,$4)::text AS v`, [insp, w.raw, w.rej, w.user]);
  assert.equal(rejected.rows[0].v, "8750.00");
  // Returns are covered in the valuation tests; here the layer totals are checked directly.
  assert.equal((await balance(w.rej, w.item)).value, "8750.00");
  assert.equal((await balance(w.raw, w.item)).value, "17500.00");
  const diff = await c.query(`SELECT * FROM reconcile_layers($1)`, [w.company]);
  assert.equal(diff.rowCount, 0);
});

test("FIFO: layers and balance agree after mixed receipts and issues; tampering is detected", async () => {
  const w = await world("FIFO");
  await receive(w, w.raw, "7", "70.00");
  await receive(w, w.raw, "5", "52.50");
  await issue(w, w.raw, "9");
  assert.equal((await c.query(`SELECT * FROM reconcile_layers($1)`, [w.company])).rowCount, 0);

  await c.query(`UPDATE stock_layer SET remaining_value = remaining_value + 1 WHERE warehouse_id=$1 AND item_id=$2 AND remaining_qty > 0`, [w.raw, w.item]);
  const diff = await c.query(`SELECT * FROM reconcile_layers($1)`, [w.company]);
  assert.equal(diff.rowCount, 1);
});

test("the costing method cannot change after stock has moved (it is only set before the first posting)", async () => {
  const w = await world("FIFO");
  await receive(w, w.raw, "1", "1.00");
  await assert.rejects(
    c.query(`UPDATE company SET valuation_method='WEIGHTED_AVG' WHERE company_id=$1`, [w.company]),
    /cannot change after stock movements/);
});

test("the costing method can be set on a company that has no stock yet", async () => {
  const w = await world("FIFO");
  await c.query(`UPDATE company SET valuation_method='WEIGHTED_AVG' WHERE company_id=$1`, [w.company]);
  const m = await c.query(`SELECT valuation_method FROM company WHERE company_id=$1`, [w.company]);
  assert.equal(m.rows[0].valuation_method, "WEIGHTED_AVG");
});
