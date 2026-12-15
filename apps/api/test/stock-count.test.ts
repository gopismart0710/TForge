// Stage 5B: physical stock count with variance approval, and the reconciliation report.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "correct-horse-battery";
let db: pg.Pool;
let server: Server;
let base: string;
let plant: string;
let fy: string;
let store: string;
let item: string;
let makerToken: string;
let checkerToken: string;
let clerkToken: string;

async function call(method: string, path: string, t?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}), ...(method === "POST" || method === "PATCH" ? { "idempotency-key": randomUUID() } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function onHand(): Promise<number> {
  const r = await db.query(`SELECT coalesce(sum(on_hand_qty),0)::numeric AS q FROM stock_balance WHERE warehouse_id=$1 AND item_id=$2`, [store, item]);
  return Number(r.rows[0].q);
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const code = `CNT-${randomUUID().slice(0, 6)}`;
  const company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Count Co','33') RETURNING company_id`, [code])).rows[0].company_id;
  plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  fy = (await db.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [company])).rows[0].fy_id;
  store = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'W1','RAW','Store 1') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  const uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id;
  item = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-CNT','Count item',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;

  const role = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'STOCK','Stock') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('STOCK_ADJ.VIEW','STOCK_ADJ.CREATE','STOCK_COUNT.VIEW','STOCK_COUNT.CREATE')`, [role]);
  const hash = await hashPassword(PASSWORD);
  const mk = async (username: string) => (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [company, username, hash])).rows[0].user_id;
  const maker = await mk("maker");
  const checker = await mk("checker");
  const clerk = await mk("clerk");
  for (const u of [maker, checker, clerk]) await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [u, role, plant]);
  await db.query(`INSERT INTO approval_grant (company_id, user_id, approval_type) VALUES ($1,$2,'STOCK_ADJUSTMENT'), ($1,$2,'STOCK_COUNT')`, [company, checker]);
  makerToken = (await call("POST", "/auth/login", undefined, { company: code, username: "maker", password: PASSWORD })).body.token;
  checkerToken = (await call("POST", "/auth/login", undefined, { company: code, username: "checker", password: PASSWORD })).body.token;
  clerkToken = (await call("POST", "/auth/login", undefined, { company: code, username: "clerk", password: PASSWORD })).body.token;

  // Seed 10 units at cost 50 through a stock adjustment, approved by the checker.
  const seed = await call("POST", "/stock-adjustments", makerToken, {
    plant_id: plant, fy_id: fy, doc_date: "2026-12-15",
    lines: [{ warehouse_id: store, item_id: item, qty: "10", unit_cost: "50", reason_code: "FOUND" }],
  });
  const ok = await call("POST", `/stock-adjustments/${seed.body.adjustment_id}/approve`, checkerToken);
  assert.equal(ok.status, 200);
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

let shortCount: string;

test("a count below the books is saved, and approval posts the shortage of 2", async () => {
  const created = await call("POST", "/stock-counts", makerToken, {
    plant_id: plant, fy_id: fy, warehouse_id: store, doc_date: "2026-12-15",
    lines: [{ item_id: item, counted_qty: "8" }],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  shortCount = created.body.count_id;
  assert.equal(await onHand(), 10, "nothing changes until the count is approved");

  const self = await call("POST", `/stock-counts/${shortCount}/approve`, makerToken);
  assert.equal(self.body.code, "SAME_USER_APPROVAL");
  const noGrant = await call("POST", `/stock-counts/${shortCount}/approve`, clerkToken);
  assert.equal(noGrant.body.code, "APPROVAL_NOT_GRANTED");

  const approved = await call("POST", `/stock-counts/${shortCount}/approve`, checkerToken);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(await onHand(), 8);
  const detail = await call("GET", `/stock-counts/${shortCount}`, makerToken);
  assert.equal(detail.body.lines[0].posted_variance, "-2.000");
});

test("a count above the books needs a unit cost at entry", async () => {
  const r = await call("POST", "/stock-counts", makerToken, {
    plant_id: plant, fy_id: fy, warehouse_id: store, doc_date: "2026-12-15",
    lines: [{ item_id: item, counted_qty: "11" }],
  });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "VALIDATION");
});

test("a count above the books, with a unit cost, adds the difference at that cost", async () => {
  const created = await call("POST", "/stock-counts", makerToken, {
    plant_id: plant, fy_id: fy, warehouse_id: store, doc_date: "2026-12-15",
    lines: [{ item_id: item, counted_qty: "11", unit_cost: "45" }],
  });
  assert.equal(created.status, 201);
  const approved = await call("POST", `/stock-counts/${created.body.count_id}/approve`, checkerToken);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(await onHand(), 11);
});

test("the reconciliation report is clean after counts and adjustments", async () => {
  const r = await call("GET", "/stock-reconciliation", makerToken);
  assert.equal(r.status, 200);
  assert.equal(r.body.clean, true, JSON.stringify(r.body));
  assert.equal(r.body.quantity_differences.length, 0);
  assert.equal(r.body.value_differences.length, 0);
});

test("the reconciliation report shows a difference when the books and the ledger disagree", async () => {
  await db.query(`UPDATE stock_balance SET on_hand_qty = on_hand_qty + 1 WHERE warehouse_id=$1 AND item_id=$2`, [store, item]);
  const r = await call("GET", "/stock-reconciliation", makerToken);
  assert.equal(r.body.clean, false);
  assert.equal(r.body.quantity_differences.length, 1);
  await db.query(`UPDATE stock_balance SET on_hand_qty = on_hand_qty - 1 WHERE warehouse_id=$1 AND item_id=$2`, [store, item]);
});
