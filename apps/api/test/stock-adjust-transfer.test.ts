// Stage 5A: stock adjustments (maker-checker, approve and post) and stock transfers (approve, dispatch, receive).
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
let companyId: string;
let plant: string;
let fy: string;
let w1: string;
let w2: string;
let item: string;
let makerToken: string;
let checkerToken: string;
let clerkToken: string;
let checkerId: string;

async function call(method: string, path: string, t?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}), ...(method === "POST" || method === "PATCH" ? { "idempotency-key": randomUUID() } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function stockOf(warehouse: string): Promise<number> {
  const r = await db.query(`SELECT coalesce(sum(on_hand_qty),0)::numeric AS q FROM stock_balance WHERE warehouse_id=$1 AND item_id=$2`, [warehouse, item]);
  return Number(r.rows[0].q);
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const code = `SAT-${randomUUID().slice(0, 6)}`;
  companyId = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Adjust Co','33') RETURNING company_id`, [code])).rows[0].company_id;
  plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [companyId])).rows[0].plant_id;
  fy = (await db.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [companyId])).rows[0].fy_id;
  w1 = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'W1','RAW','Store 1') RETURNING warehouse_id`, [companyId, plant])).rows[0].warehouse_id;
  w2 = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'W2','RAW','Store 2') RETURNING warehouse_id`, [companyId, plant])).rows[0].warehouse_id;
  const uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [companyId])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [companyId])).rows[0].category_id;
  item = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-ADJ','Adjust item',$2,$3) RETURNING item_id`, [companyId, cat, uom])).rows[0].item_id;

  const role = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'STOCK','Stock') RETURNING role_id`, [companyId])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('STOCK_ADJ.VIEW','STOCK_ADJ.CREATE','STOCK_TRF.VIEW','STOCK_TRF.CREATE','STOCK_TRF.MOVE')`, [role]);
  const hash = await hashPassword(PASSWORD);
  const mk = async (username: string) => (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [companyId, username, hash])).rows[0].user_id;
  const maker = await mk("maker");
  checkerId = await mk("checker");
  const clerk = await mk("clerk");
  for (const u of [maker, checkerId, clerk]) await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [u, role, plant]);
  for (const type of ["STOCK_ADJUSTMENT", "STOCK_TRANSFER"]) {
    await db.query(`INSERT INTO approval_grant (company_id, user_id, approval_type) VALUES ($1,$2,$3)`, [companyId, checkerId, type]);
  }
  makerToken = (await call("POST", "/auth/login", undefined, { company: code, username: "maker", password: PASSWORD })).body.token;
  checkerToken = (await call("POST", "/auth/login", undefined, { company: code, username: "checker", password: PASSWORD })).body.token;
  clerkToken = (await call("POST", "/auth/login", undefined, { company: code, username: "clerk", password: PASSWORD })).body.token;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

let increase: string;

test("an increase of 10 at cost 50 is created as a draft and posts only when approved by someone else", async () => {
  const created = await call("POST", "/stock-adjustments", makerToken, {
    plant_id: plant, fy_id: fy, doc_date: "2026-12-15",
    lines: [{ warehouse_id: w1, item_id: item, qty: "10", unit_cost: "50", reason_code: "FOUND" }],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.status, "DRAFT");
  increase = created.body.adjustment_id;
  assert.equal(await stockOf(w1), 0, "nothing is posted while it is a draft");

  const self = await call("POST", `/stock-adjustments/${increase}/approve`, makerToken);
  assert.equal(self.status >= 400, true);
  assert.equal(self.body.code, "SAME_USER_APPROVAL");

  const noGrant = await call("POST", `/stock-adjustments/${increase}/approve`, clerkToken);
  assert.equal(noGrant.status >= 400, true);
  assert.equal(noGrant.body.code, "APPROVAL_NOT_GRANTED");

  const ok = await call("POST", `/stock-adjustments/${increase}/approve`, checkerToken);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.status, "POSTED");
  assert.equal(await stockOf(w1), 10);
});

test("a decrease of 3 (damaged) posts and leaves 7; decreasing more than is in stock is refused", async () => {
  const dec = await call("POST", "/stock-adjustments", makerToken, {
    plant_id: plant, fy_id: fy, doc_date: "2026-12-15",
    lines: [{ warehouse_id: w1, item_id: item, qty: "-3", reason_code: "DAMAGED" }],
  });
  assert.equal(dec.status, 201);
  const ok = await call("POST", `/stock-adjustments/${dec.body.adjustment_id}/approve`, checkerToken);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(await stockOf(w1), 7);

  const big = await call("POST", "/stock-adjustments", makerToken, {
    plant_id: plant, fy_id: fy, doc_date: "2026-12-15",
    lines: [{ warehouse_id: w1, item_id: item, qty: "-50", reason_code: "LOST" }],
  });
  const refused = await call("POST", `/stock-adjustments/${big.body.adjustment_id}/approve`, checkerToken);
  assert.equal(refused.status >= 400, true);
  assert.equal(refused.body.code, "R2_STOCK_SHORT");
  assert.equal(await stockOf(w1), 7, "a refused adjustment posts nothing");
});

test("an increase without a unit cost is refused, and an unknown reason is refused", async () => {
  const noCost = await call("POST", "/stock-adjustments", makerToken, {
    plant_id: plant, fy_id: fy, doc_date: "2026-12-15",
    lines: [{ warehouse_id: w1, item_id: item, qty: "2", reason_code: "FOUND" }],
  });
  assert.equal(noCost.status, 400);
  const badReason = await call("POST", "/stock-adjustments", makerToken, {
    plant_id: plant, fy_id: fy, doc_date: "2026-12-15",
    lines: [{ warehouse_id: w1, item_id: item, qty: "-1", reason_code: "BECAUSE" }],
  });
  assert.equal(badReason.status, 400);
});

let transfer: string;

test("a transfer of 4 from W1 to W2 moves stock when dispatched and received, at the same value", async () => {
  const created = await call("POST", "/stock-transfers", makerToken, {
    fy_id: fy, doc_date: "2026-12-15", from_warehouse_id: w1, to_warehouse_id: w2,
    lines: [{ item_id: item, qty: "4" }],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  transfer = created.body.transfer_id;

  const early = await call("POST", `/stock-transfers/${transfer}/dispatch`, makerToken);
  assert.equal(early.status >= 400, true, "dispatch needs an approved transfer");
  assert.equal(early.body.code, "TRANSFER_NOT_APPROVED");

  const self = await call("POST", `/stock-transfers/${transfer}/approve`, makerToken);
  assert.equal(self.body.code, "SAME_USER_APPROVAL");
  const approved = await call("POST", `/stock-transfers/${transfer}/approve`, checkerToken);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.status, "APPROVED");

  const dispatched = await call("POST", `/stock-transfers/${transfer}/dispatch`, makerToken);
  assert.equal(dispatched.status, 200, JSON.stringify(dispatched.body));
  assert.equal(dispatched.body.status, "IN_TRANSIT");
  assert.equal(await stockOf(w1), 3);
  assert.equal(await stockOf(w2), 0, "goods in transit are not yet in the receiving store");

  const received = await call("POST", `/stock-transfers/${transfer}/receive`, checkerToken);
  assert.equal(received.status, 200, JSON.stringify(received.body));
  assert.equal(received.body.status, "RECEIVED");
  assert.equal(await stockOf(w2), 4);

  const values = await db.query(
    `SELECT movement_type, value_amount::numeric AS v FROM stock_ledger
      WHERE source_doc_type='STOCK_TRANSFER' AND source_doc_id=$1 ORDER BY ledger_id`, [transfer]);
  assert.equal(values.rows[0].movement_type, "TRANSFER_OUT");
  assert.equal(values.rows[1].movement_type, "TRANSFER_IN");
  assert.equal(Number(values.rows[1].v), Number(values.rows[0].v), "the value received equals the value sent");
});

test("the detail views return the header and lines", async () => {
  const adj = await call("GET", `/stock-adjustments/${increase}`, makerToken);
  assert.equal(adj.status, 200);
  assert.equal(adj.body.lines.length, 1);
  assert.equal(adj.body.lines[0].item_code, "RM-ADJ");
  const tr = await call("GET", `/stock-transfers/${transfer}`, makerToken);
  assert.equal(tr.status, 200);
  assert.equal(tr.body.status, "RECEIVED");
  assert.equal(tr.body.lines[0].qty, "4.000");
});
