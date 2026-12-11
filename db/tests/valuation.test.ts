// Stock valuation tests (decision D1): inspection on received quantity, rejects reversed on return.
// Uses the worked example from legacy inspection MIC-17/0671: 15,000 received at 26,250,
// 10,000 accepted, 5,000 rejected. Real PostgreSQL. Each test builds its own company.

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

interface W { company: string; plant: string; raw: string; rej: string; item: string; supplier: string; user: string }

async function world(): Promise<W> {
  const tag = randomUUID().slice(0, 8);
  const company = (await c.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Val Co','33') RETURNING company_id`, [`VC-${tag}`])).rows[0].company_id as string;
  const plant = (await c.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id as string;
  const uom = (await c.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id as string;
  const cat = (await c.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id as string;
  const item = (await c.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'LH-100','Lamp holder',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id as string;
  const raw = (await c.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'RAW','RAW','Raw') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id as string;
  const rej = (await c.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'REJ','REJECTED','Rejected') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id as string;
  const supplier = (await c.query(`INSERT INTO supplier (company_id,code,name) VALUES ($1,'S-1','Supplier One') RETURNING supplier_id`, [company])).rows[0].supplier_id as string;
  const user = (await c.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'qc','QC','x') RETURNING user_id`, [company])).rows[0].user_id as string;
  return { company, plant, raw, rej, item, supplier, user };
}

async function receive(w: W, qty: string, value: string): Promise<void> {
  await c.query(
    `SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',$5::numeric,'MATERIAL_INWARD',$6,NULL,$7,NULL,$8,false,$9::numeric)`,
    [w.company, w.plant, w.raw, w.item, qty, randomUUID(), randomUUID(), w.user, value],
  );
}

async function inspect(w: W, inspected: number, accepted: number, rejected: number): Promise<string> {
  const r = await c.query(
    `INSERT INTO inspection (company_id,plant_id,inspection_type,item_id,source_doc_type,source_doc_id,inspected_qty,accepted_qty,rejected_qty,inspected_by)
     VALUES ($1,$2,'INCOMING',$3,'MATERIAL_INWARD',$4,$5,$6,$7,$8) RETURNING inspection_id`,
    [w.company, w.plant, w.item, randomUUID(), inspected, accepted, rejected, w.user],
  );
  return r.rows[0].inspection_id as string;
}

async function balance(warehouse: string, item: string): Promise<{ qty: string; value: string }> {
  const r = await c.query(
    `SELECT on_hand_qty::text AS qty, value_amount::text AS value FROM stock_balance WHERE warehouse_id=$1 AND item_id=$2`,
    [warehouse, item],
  );
  return r.rows[0] ?? { qty: "0", value: "0" };
}

test("D1: receipt of 15,000 at 26,250 is valued on the received quantity", async () => {
  const w = await world();
  await receive(w, "15000", "26250");
  const b = await balance(w.raw, w.item);
  assert.equal(b.qty, "15000.000");
  assert.equal(b.value, "26250.00");
});

test("D1: inspection moves the 5,000 rejected to the rejected store at 8,750; total value is unchanged", async () => {
  const w = await world();
  await receive(w, "15000", "26250");
  const insp = await inspect(w, 15000, 10000, 5000);
  const v = await c.query(`SELECT post_inspection_rejects($1,$2,$3,$4)::text AS v`, [insp, w.raw, w.rej, w.user]);
  assert.equal(v.rows[0].v, "8750.00");

  const raw = await balance(w.raw, w.item);
  const rej = await balance(w.rej, w.item);
  assert.equal(raw.qty, "10000.000");
  assert.equal(raw.value, "17500.00");
  assert.equal(rej.qty, "5000.000");
  assert.equal(rej.value, "8750.00");
  assert.equal(Number(raw.value) + Number(rej.value), 26250);
});

test("D1: the same inspection cannot be posted twice (R4)", async () => {
  const w = await world();
  await receive(w, "15000", "26250");
  const insp = await inspect(w, 15000, 10000, 5000);
  await c.query(`SELECT post_inspection_rejects($1,$2,$3,$4)`, [insp, w.raw, w.rej, w.user]);
  await assert.rejects(c.query(`SELECT post_inspection_rejects($1,$2,$3,$4)`, [insp, w.raw, w.rej, w.user]),
    (err: Error & { code?: string }) => err.code === "23505");
});

test("D1: a partial return of 2,000 reverses 3,500; the rest stays at 5,250", async () => {
  const w = await world();
  await receive(w, "15000", "26250");
  const insp = await inspect(w, 15000, 10000, 5000);
  await c.query(`SELECT post_inspection_rejects($1,$2,$3,$4)`, [insp, w.raw, w.rej, w.user]);

  const ret = await c.query(`SELECT post_purchase_return($1,$2,$3,$4,$5,2000,$6)::text AS id`, [w.company, w.plant, w.supplier, w.rej, w.item, w.user]);
  const pr = await c.query(`SELECT value_amount::text AS v, unit_cost::text AS u FROM purchase_return WHERE purchase_return_id=$1`, [ret.rows[0].id]);
  assert.equal(pr.rows[0].v, "3500.00");
  assert.equal(pr.rows[0].u, "1.7500");

  const rej = await balance(w.rej, w.item);
  assert.equal(rej.qty, "3000.000");
  assert.equal(rej.value, "5250.00");
});

test("D1: returning more than the rejected quantity is refused (R2)", async () => {
  const w = await world();
  await receive(w, "15000", "26250");
  const insp = await inspect(w, 15000, 10000, 5000);
  await c.query(`SELECT post_inspection_rejects($1,$2,$3,$4)`, [insp, w.raw, w.rej, w.user]);
  await assert.rejects(c.query(`SELECT post_purchase_return($1,$2,$3,$4,$5,5001,$6)`, [w.company, w.plant, w.supplier, w.rej, w.item, w.user]),
    /R2_STOCK_SHORT/);
});

test("D1: returning the whole rejected quantity clears its value exactly (no paise left behind)", async () => {
  const w = await world();
  await receive(w, "15000", "26250");
  const insp = await inspect(w, 15000, 10000, 5000);
  await c.query(`SELECT post_inspection_rejects($1,$2,$3,$4)`, [insp, w.raw, w.rej, w.user]);
  await c.query(`SELECT post_purchase_return($1,$2,$3,$4,$5,1000,$6)`, [w.company, w.plant, w.supplier, w.rej, w.item, w.user]);
  await c.query(`SELECT post_purchase_return($1,$2,$3,$4,$5,4000,$6)`, [w.company, w.plant, w.supplier, w.rej, w.item, w.user]);
  const rej = await balance(w.rej, w.item);
  assert.equal(rej.qty, "0.000");
  assert.equal(rej.value, "0.00");
});

test("D1: rounding: 3 units at 10.00 split 1 and 2 still sums to 10.00 in value", async () => {
  const w = await world();
  await receive(w, "3", "10.00");
  const insp = await inspect(w, 3, 2, 1);
  const v = await c.query(`SELECT post_inspection_rejects($1,$2,$3,$4)::text AS v`, [insp, w.raw, w.rej, w.user]);
  assert.equal(v.rows[0].v, "3.33");
  const raw = await balance(w.raw, w.item);
  const rej = await balance(w.rej, w.item);
  assert.equal(Number(raw.value) + Number(rej.value), 10);
});

test("D1: a purchase return must name a supplier of the same company", async () => {
  const w = await world();
  const other = await world();
  await receive(w, "10", "100");
  const insp = await inspect(w, 10, 9, 1);
  await c.query(`SELECT post_inspection_rejects($1,$2,$3,$4)`, [insp, w.raw, w.rej, w.user]);
  await assert.rejects(c.query(`SELECT post_purchase_return($1,$2,$3,$4,$5,1,$6)`, [w.company, w.plant, other.supplier, w.rej, w.item, w.user]),
    /does not belong to company/);
});

test("C7 (value): reconciliation is clean after postings and detects a value changed outside the posting function", async () => {
  const w = await world();
  await receive(w, "15000", "26250");
  const insp = await inspect(w, 15000, 10000, 5000);
  await c.query(`SELECT post_inspection_rejects($1,$2,$3,$4)`, [insp, w.raw, w.rej, w.user]);
  await c.query(`SELECT post_purchase_return($1,$2,$3,$4,$5,2000,$6)`, [w.company, w.plant, w.supplier, w.rej, w.item, w.user]);

  const clean = await c.query(`SELECT * FROM reconcile_value($1)`, [w.company]);
  assert.equal(clean.rowCount, 0);

  await c.query(`UPDATE stock_balance SET value_amount = value_amount + 100 WHERE warehouse_id=$1 AND item_id=$2`, [w.raw, w.item]);
  const diff = await c.query(`SELECT * FROM reconcile_value($1)`, [w.company]);
  assert.equal(diff.rowCount, 1);
  assert.equal(diff.rows[0].balance_value, "17600.00");
  assert.equal(diff.rows[0].ledger_value, "17500.00");
});

test("audit: the purchase return is written to the audit trail with the posting user", async () => {
  const w = await world();
  await receive(w, "10", "100");
  const insp = await inspect(w, 10, 9, 1);
  await c.query(`SELECT post_inspection_rejects($1,$2,$3,$4)`, [insp, w.raw, w.rej, w.user]);
  await c.query(`SELECT set_config('app.user_id', $1, false)`, [w.user]);
  const ret = await c.query(`SELECT post_purchase_return($1,$2,$3,$4,$5,1,$6)::text AS id`, [w.company, w.plant, w.supplier, w.rej, w.item, w.user]);
  const a = await c.query(`SELECT action, user_id FROM audit_log WHERE entity_type='purchase_return' AND entity_id=$1 ORDER BY audit_id`, [ret.rows[0].id]);
  assert.equal(a.rows[0].action, "CREATE");
  assert.equal(a.rows[0].user_id, w.user);
});
