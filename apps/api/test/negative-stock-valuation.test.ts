// Stage 5 part 2: negative stock is posted only against an approved exception, valued at average cost.
// Checks run against the posting function directly, so the figures are the ones the books would hold.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
let db: pg.Pool;

interface Setup { company: string; plant: string; warehouse: string; item: string; item2: string; requester: string; approver: string }
let fifo: Setup;
let avg: Setup;
let job: string;

async function setupCompany(method: "FIFO" | "WEIGHTED_AVG", tag: string): Promise<Setup> {
  const company = (await db.query(
    `INSERT INTO company (code,name,state_code,valuation_method) VALUES ($1,'Valuation Co','33',$2) RETURNING company_id`,
    [`NV-${tag}`, method])).rows[0].company_id;
  const plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  const uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id;
  const item = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-1','Steel',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  const item2 = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-2','Never bought',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  const warehouse = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'RAW','RAW','Raw') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  const hash = "x";
  const requester = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'requester','Requester',$2) RETURNING user_id`, [company, hash])).rows[0].user_id;
  const approver = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'approver','Approver',$2) RETURNING user_id`, [company, hash])).rows[0].user_id;
  return { company, plant, warehouse, item, item2, requester, approver };
}

/** Receives stock at a unit cost through the same posting function the GRN and the count use. */
async function receive(s: Setup, qty: number, unitCost: number, item = s.item) {
  await db.query(
    `SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',$5,'RECEIPT',gen_random_uuid(),NULL,gen_random_uuid(),$6,$7,false,NULL)`,
    [s.company, s.plant, s.warehouse, item, qty, unitCost, s.requester]);
}

/** Issues to the shop floor, the same way the job card issue does. */
async function issue(s: Setup, qty: number, docId: string, item = s.item): Promise<string> {
  const r = await db.query(
    `SELECT post_stock_movement($1,$2,$3,$4,'TRANSFER_OUT',$5,'JOB_CARD_ISSUE',$6,NULL,gen_random_uuid(),NULL,$7,false,NULL) AS id`,
    [s.company, s.plant, s.warehouse, item, qty, docId, s.requester]);
  return r.rows[0].id;
}

async function approvedException(s: Setup, qty: number, docId: string, item = s.item): Promise<string> {
  const exc = (await db.query(
    `INSERT INTO stock_negative_exception (company_id,plant_id,warehouse_id,item_id,qty,source_doc_type,source_doc_id,reason,requested_by)
     VALUES ($1,$2,$3,$4,$5,'JOB_CARD_ISSUE',$6,'Issued before the receipt was booked',$7) RETURNING exception_id`,
    [s.company, s.plant, s.warehouse, item, qty, docId, s.requester])).rows[0].exception_id;
  await db.query(`SELECT decide_negative_exception($1,$2,false)`, [exc, s.approver]);
  return exc;
}

async function balance(s: Setup, item = s.item) {
  return (await db.query(
    `SELECT on_hand_qty::text AS qty, value_amount::text AS value FROM stock_balance WHERE warehouse_id=$1 AND item_id=$2`,
    [s.warehouse, item])).rows[0];
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  const tag = randomUUID().slice(0, 8);
  fifo = await setupCompany("FIFO", `F${tag}`);
  avg = await setupCompany("WEIGHTED_AVG", `A${tag}`);
  job = randomUUID();
});

after(async () => {
  await db.end();
});

test("FIFO: without an approved exception, an issue beyond stock is still refused", async () => {
  await receive(fifo, 10, 20);
  await assert.rejects(issue(fifo, 14, job), /R2_STOCK_SHORT/);
  const b = await balance(fifo);
  assert.equal(b.qty, "10.000");
  assert.equal(b.value, "200.00");
});

test("FIFO: with an approved exception the shortfall is valued at average cost and the balance goes negative", async () => {
  const exc = await approvedException(fifo, 4, job);
  const ledgerId = await issue(fifo, 14, job);
  const led = (await db.query(`SELECT value_amount::text AS v FROM stock_ledger WHERE ledger_id=$1`, [ledgerId])).rows[0];
  assert.equal(led.v, "280.00"); // 10 units from stock at 200, plus 4 short at the average of 20
  const b = await balance(fifo);
  assert.equal(b.qty, "-4.000");
  assert.equal(b.value, "-80.00");
  const used = (await db.query(`SELECT status, used_ledger_id FROM stock_negative_exception WHERE exception_id=$1`, [exc])).rows[0];
  assert.equal(used.status, "USED");
  assert.equal(Number(used.used_ledger_id), Number(ledgerId));
});

test("FIFO: the books still agree after a negative posting (balance, ledger and cost layers)", async () => {
  const layers = (await db.query(`SELECT count(*)::int AS n FROM reconcile_layers($1)`, [fifo.company])).rows[0].n;
  const qty = (await db.query(`SELECT count(*)::int AS n FROM reconcile_stock($1)`, [fifo.company])).rows[0].n;
  assert.equal(layers, 0);
  assert.equal(qty, 0);
});

test("FIFO: an exception can be used only once", async () => {
  await assert.rejects(issue(fifo, 4, job), /R2_STOCK_SHORT/);
});

test("FIFO: an exception for a different quantity does not cover the shortfall", async () => {
  const other = randomUUID();
  await approvedException(fifo, 3, other);
  await assert.rejects(issue(fifo, 4, other), /R2_STOCK_SHORT/);
});

test("FIFO: a shortfall on an item that was never bought is refused, because no cost is known", async () => {
  const other = randomUUID();
  await approvedException(fifo, 2, other, fifo.item2);
  await assert.rejects(issue(fifo, 2, other, fifo.item2), /NEGATIVE_NO_COST/);
});

test("weighted average: the shortfall is valued at the running average and the balance goes negative", async () => {
  await receive(avg, 10, 20);
  await approvedException(avg, 4, job);
  const ledgerId = await issue(avg, 14, job);
  const led = (await db.query(`SELECT value_amount::text AS v FROM stock_ledger WHERE ledger_id=$1`, [ledgerId])).rows[0];
  assert.equal(led.v, "280.00");
  const b = await balance(avg);
  assert.equal(b.qty, "-4.000");
  assert.equal(b.value, "-80.00");
});

test("the negative-posting switch can no longer be used to bypass an exception", async () => {
  await assert.rejects(
    db.query(`SELECT post_stock_movement($1,$2,$3,$4,'TRANSFER_OUT',1,'JOB_CARD_ISSUE',gen_random_uuid(),NULL,gen_random_uuid(),NULL,NULL,true,NULL)`,
      [fifo.company, fifo.plant, fifo.warehouse, fifo.item]),
    /NEGATIVE_NOT_ALLOWED/);
});

test("FIFO: stock received later settles the negative quantity; the difference to purchase cost is a variance", async () => {
  // Stock is at -4 with value -80 (the shortfall was valued at 20 each). Receive 10 at 25 (value 250).
  await receive(fifo, 10, 25);
  // 4 units settle the negative at their cover of 80; they cost 100 at purchase, so the variance is 20.
  const b = await balance(fifo);
  assert.equal(b.qty, "6.000");
  assert.equal(b.value, "150.00"); // 6 units left at 25
  const v = (await db.query(
    `SELECT settled_qty::text AS s, cover_value::text AS c, purchase_value::text AS p, variance_amount::text AS v
       FROM stock_cost_variance WHERE company_id=$1 AND item_id=$2`, [fifo.company, fifo.item])).rows[0];
  assert.equal(v.s, "4.000");
  assert.equal(v.c, "80.00");
  assert.equal(v.p, "100.00");
  assert.equal(v.v, "20.00");
});

test("FIFO: after settlement the books still agree", async () => {
  const layers = (await db.query(`SELECT count(*)::int AS n FROM reconcile_layers($1)`, [fifo.company])).rows[0].n;
  const qty = (await db.query(`SELECT count(*)::int AS n FROM reconcile_stock($1)`, [fifo.company])).rows[0].n;
  assert.equal(layers, 0);
  assert.equal(qty, 0);
});

test("weighted average: a receipt smaller than the negative settles part of it, and the rest stays negative", async () => {
  // Average company is at -4 with value -80. Receive 2 at 25 (value 50): settles 2 at cover 40, purchase 50, variance 10.
  await receive(avg, 2, 25);
  const b = await balance(avg);
  assert.equal(b.qty, "-2.000");
  assert.equal(b.value, "-40.00");
  const v = (await db.query(
    `SELECT variance_amount::text AS v FROM stock_cost_variance WHERE company_id=$1 AND item_id=$2 ORDER BY created_at DESC LIMIT 1`,
    [avg.company, avg.item])).rows[0];
  assert.equal(v.v, "10.00");
});

test("weighted average: a receipt larger than the remaining negative settles it and leaves the rest in stock", async () => {
  // Now at -2 with value -40. Receive 5 at 30 (value 150): settles 2 at cover 40, purchase 60, variance 20.
  await receive(avg, 5, 30);
  const b = await balance(avg);
  assert.equal(b.qty, "3.000");
  assert.equal(b.value, "90.00"); // 3 units at 30
});
