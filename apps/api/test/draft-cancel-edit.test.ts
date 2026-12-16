// Stage 5: a draft count can be edited, and a draft count, adjustment or transfer can be cancelled. Posted documents cannot.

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
let store2: string;
let item: string;
let makerToken: string;
let checkerToken: string;

async function call(method: string, path: string, t?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(t ? { authorization: `Bearer ${t}` } : {}),
      ...(method !== "GET" ? { "idempotency-key": randomUUID() } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const code = `DC-${randomUUID().slice(0, 6)}`;
  const company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Draft Co','33') RETURNING company_id`, [code])).rows[0].company_id;
  plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  fy = (await db.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [company])).rows[0].fy_id;
  store = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'W1','RAW','Store 1') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  store2 = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'W2','RAW','Store 2') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  const uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id;
  item = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-DR','Draft item',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;

  const role = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'STOCK','Stock') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('STOCK_ADJ.VIEW','STOCK_ADJ.CREATE','STOCK_COUNT.VIEW','STOCK_COUNT.CREATE','STOCK_TRF.VIEW','STOCK_TRF.CREATE')`, [role]);
  const hash = await hashPassword(PASSWORD);
  const mk = async (username: string) => (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [company, username, hash])).rows[0].user_id;
  const maker = await mk("maker");
  const checker = await mk("checker");
  for (const u of [maker, checker]) await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [u, role, plant]);
  await db.query(`INSERT INTO approval_grant (company_id, user_id, approval_type) VALUES ($1,$2,'STOCK_ADJUSTMENT'), ($1,$2,'STOCK_COUNT'), ($1,$2,'STOCK_TRANSFER')`, [company, checker]);
  makerToken = (await call("POST", "/auth/login", undefined, { company: code, username: "maker", password: PASSWORD })).body.token;
  checkerToken = (await call("POST", "/auth/login", undefined, { company: code, username: "checker", password: PASSWORD })).body.token;

  // Seed 10 units at 50 through an approved adjustment.
  const seed = await call("POST", "/stock-adjustments", makerToken, {
    plant_id: plant, fy_id: fy, doc_date: "2026-12-15",
    lines: [{ warehouse_id: store, item_id: item, qty: "10", unit_cost: "50", reason_code: "FOUND" }],
  });
  assert.equal((await call("POST", `/stock-adjustments/${seed.body.adjustment_id}/approve`, checkerToken)).status, 200);
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("a draft count can be edited: the counted quantities are replaced", async () => {
  const created = await call("POST", "/stock-counts", makerToken, {
    plant_id: plant, fy_id: fy, warehouse_id: store, doc_date: "2026-12-15",
    lines: [{ item_id: item, counted_qty: "9" }],
  });
  assert.equal(created.status, 201);
  const edited = await call("PUT", `/stock-counts/${created.body.count_id}`, makerToken, {
    lines: [{ item_id: item, counted_qty: "8" }],
  });
  assert.equal(edited.status, 200);
  const q = (await db.query(`SELECT counted_qty::text AS q FROM stock_count_line WHERE count_id=$1`, [created.body.count_id])).rows;
  assert.deepEqual(q.map((r) => r.q), ["8.000"]);
});

test("a cancelled count cannot be edited or approved, and cannot be cancelled again", async () => {
  const created = await call("POST", "/stock-counts", makerToken, {
    plant_id: plant, fy_id: fy, warehouse_id: store, doc_date: "2026-12-15",
    lines: [{ item_id: item, counted_qty: "7" }],
  });
  const cancelled = await call("POST", `/stock-counts/${created.body.count_id}/cancel`, makerToken);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.status, "CANCELLED");
  const edit = await call("PUT", `/stock-counts/${created.body.count_id}`, makerToken, { lines: [{ item_id: item, counted_qty: "6" }] });
  assert.equal(edit.status, 400);
  assert.equal(edit.body.code, "COUNT_NOT_DRAFT");
  const approve = await call("POST", `/stock-counts/${created.body.count_id}/approve`, checkerToken);
  assert.equal(approve.status, 400);
  const again = await call("POST", `/stock-counts/${created.body.count_id}/cancel`, makerToken);
  assert.equal(again.body.code, "COUNT_NOT_DRAFT");
});

test("a draft adjustment can be cancelled, and then cannot be approved", async () => {
  const draft = await call("POST", "/stock-adjustments", makerToken, {
    plant_id: plant, fy_id: fy, doc_date: "2026-12-15",
    lines: [{ warehouse_id: store, item_id: item, qty: "-1", reason_code: "DAMAGED" }],
  });
  const cancelled = await call("POST", `/stock-adjustments/${draft.body.adjustment_id}/cancel`, makerToken);
  assert.equal(cancelled.status, 200);
  const approve = await call("POST", `/stock-adjustments/${draft.body.adjustment_id}/approve`, checkerToken);
  assert.equal(approve.body.code, "ADJUSTMENT_NOT_DRAFT");
});

test("a posted adjustment cannot be cancelled, and the stock stays as posted", async () => {
  const before = (await db.query(`SELECT on_hand_qty::text AS q FROM stock_balance WHERE warehouse_id=$1 AND item_id=$2`, [store, item])).rows[0].q;
  const seed = (await db.query(`SELECT adjustment_id FROM stock_adjustment WHERE company_id=(SELECT company_id FROM plant WHERE plant_id=$1) AND status='POSTED' LIMIT 1`, [plant])).rows[0];
  const r = await call("POST", `/stock-adjustments/${seed.adjustment_id}/cancel`, makerToken);
  assert.equal(r.body.code, "ADJUSTMENT_NOT_DRAFT");
  const after = (await db.query(`SELECT on_hand_qty::text AS q FROM stock_balance WHERE warehouse_id=$1 AND item_id=$2`, [store, item])).rows[0].q;
  assert.equal(after, before);
});

test("a draft transfer can be cancelled, and then cannot be approved", async () => {
  const draft = await call("POST", "/stock-transfers", makerToken, {
    plant_id: plant, fy_id: fy, doc_date: "2026-12-15", from_warehouse_id: store, to_warehouse_id: store2,
    lines: [{ item_id: item, qty: "2" }],
  });
  assert.equal(draft.status, 201);
  const cancelled = await call("POST", `/stock-transfers/${draft.body.transfer_id}/cancel`, makerToken);
  assert.equal(cancelled.status, 200);
  const approve = await call("POST", `/stock-transfers/${draft.body.transfer_id}/approve`, checkerToken);
  assert.equal(approve.body.code, "TRANSFER_NOT_DRAFT");
});
