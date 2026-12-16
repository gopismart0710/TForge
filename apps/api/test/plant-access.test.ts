// Stage 7 step 1: a user works only in the plants assigned to the user; owner and admin (ADMIN.MANAGE) work in all plants.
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
let p1: string;
let p2: string;
let w1: string;
let w2: string;
let fy: string;
let item: string;
let plant1Token: string;
let ownerToken: string;
let ownerAdjustmentInPlant2: string;

async function call(method: string, path: string, t?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}), ...(method === "POST" || method === "PATCH" ? { "idempotency-key": randomUUID() } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function login(username: string): Promise<string> {
  const r = await call("POST", "/auth/login", undefined, { company: CODE, username, password: PASSWORD });
  assert.equal(r.status, 200, `login ${username}: ${JSON.stringify(r.body)}`);
  return r.body.token as string;
}

let CODE: string;
let companyId: string;
let recvToken: string;

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  CODE = `PLA-${randomUUID().slice(0, 6)}`;
  const company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Plant Access Co','33') RETURNING company_id`, [CODE])).rows[0].company_id;
  companyId = company;
  p1 = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  p2 = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P2','Plant 2','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  fy = (await db.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [company])).rows[0].fy_id;
  w1 = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'W1','RAW','Store 1') RETURNING warehouse_id`, [company, p1])).rows[0].warehouse_id;
  w2 = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'W2','RAW','Store 2') RETURNING warehouse_id`, [company, p2])).rows[0].warehouse_id;
  const uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id;
  item = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-PA','Plant item',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;

  // Clerk-level role: stock adjustments only, no management permission.
  const clerkRole = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'CLERK','Clerk') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(
    `INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('STOCK_ADJ.VIEW','STOCK_ADJ.CREATE','STOCK_TRF.VIEW','STOCK_TRF.CREATE','STOCK_TRF.MOVE','WAREHOUSE.VIEW')`,
    [clerkRole],
  );
  // Owner role: stock adjustments plus management.
  const ownerRole = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'OWNER','Owner') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(
    `INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('STOCK_ADJ.VIEW','STOCK_ADJ.CREATE','ADMIN.MANAGE')`,
    [ownerRole],
  );

  const hash = await hashPassword(PASSWORD);
  const mk = async (username: string) => (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [company, username, hash])).rows[0].user_id;
  const clerk = await mk("clerk1");
  const owner = await mk("owner");
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [clerk, clerkRole, p1]);
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [owner, ownerRole, p1]);

  // The plant 2 receiver: may receive transfers, works only in plant 2.
  const recvRole = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'RECV','Receiver') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(
    `INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('STOCK_TRF.VIEW','STOCK_TRF.MOVE')`,
    [recvRole],
  );
  const recv = await mk("recv2");
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [recv, recvRole, p2]);

  plant1Token = await login("clerk1");
  ownerToken = await login("owner");
  recvToken = await login("recv2");

  // The owner creates a draft adjustment in plant 2 (allowed for management).
  const created = await call("POST", "/stock-adjustments", ownerToken, {
    plant_id: p2, fy_id: fy, doc_date: "2026-12-16",
    lines: [{ warehouse_id: w2, item_id: item, qty: "5", unit_cost: "10", reason_code: "FOUND" }],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  ownerAdjustmentInPlant2 = created.body.adjustment_id ?? created.body.id;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("a plant user cannot create a document for another plant", async () => {
  const r = await call("POST", "/stock-adjustments", plant1Token, {
    plant_id: p2, fy_id: fy, doc_date: "2026-12-16",
    lines: [{ warehouse_id: w2, item_id: item, qty: "1", unit_cost: "10", reason_code: "FOUND" }],
  });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "PLANT_NOT_ALLOWED");
});

test("a plant user cannot post using a store from another plant even when the plant named is their own", async () => {
  const r = await call("POST", "/stock-adjustments", plant1Token, {
    plant_id: p1, fy_id: fy, doc_date: "2026-12-16",
    lines: [{ warehouse_id: w2, item_id: item, qty: "1", unit_cost: "10", reason_code: "FOUND" }],
  });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "PLANT_NOT_ALLOWED");
});

test("a plant user can create a document in their own plant", async () => {
  const r = await call("POST", "/stock-adjustments", plant1Token, {
    plant_id: p1, fy_id: fy, doc_date: "2026-12-16",
    lines: [{ warehouse_id: w1, item_id: item, qty: "1", unit_cost: "10", reason_code: "FOUND" }],
  });
  assert.notEqual(r.body?.code, "PLANT_NOT_ALLOWED", JSON.stringify(r.body));
  assert.equal(r.status, 201, JSON.stringify(r.body));
});

test("a plant user cannot act on a document that belongs to another plant", async () => {
  const r = await call("POST", `/stock-adjustments/${ownerAdjustmentInPlant2}/approve`, plant1Token);
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "PLANT_NOT_ALLOWED");
});

test("management (owner) can act in any plant", async () => {
  const r = await call("POST", `/stock-adjustments/${ownerAdjustmentInPlant2}/approve`, ownerToken);
  assert.notEqual(r.body?.code, "PLANT_NOT_ALLOWED", JSON.stringify(r.body));
});

test("auth/me tells the screen which plants the user works in (null for management)", async () => {
  const clerk = await call("GET", "/auth/me", plant1Token);
  assert.deepEqual(clerk.body.plants, [p1]);
  const owner = await call("GET", "/auth/me", ownerToken);
  assert.equal(owner.body.plants, null);
});

test("inter-plant transfer: the sending plant creates it, and only the receiving plant can receive it", async () => {
  const created = await call("POST", "/stock-transfers", plant1Token, {
    fy_id: fy, doc_date: "2026-12-16", from_warehouse_id: w1, to_warehouse_id: w2,
    lines: [{ item_id: item, qty: "1" }],
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const id = created.body.transfer_id;
  const bySender = await call("POST", `/stock-transfers/${id}/receive`, plant1Token);
  assert.equal(bySender.status, 403);
  assert.equal(bySender.body.code, "PLANT_NOT_ALLOWED");
  const byReceiver = await call("POST", `/stock-transfers/${id}/receive`, recvToken);
  assert.notEqual(byReceiver.body?.code, "PLANT_NOT_ALLOWED", JSON.stringify(byReceiver.body));
});

test("owner dashboard: management only; clerks are refused", async () => {
  const owner = await call("GET", "/dashboard/production", ownerToken);
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  assert.equal(Array.isArray(owner.body.plants), true);
  const clerk = await call("GET", "/dashboard/production", plant1Token);
  assert.equal(clerk.status, 403);
});

test("reads: a plant user cannot open another plant's document, and lists leave it out", async () => {
  const one = await call("GET", `/stock-adjustments/${ownerAdjustmentInPlant2}`, plant1Token);
  assert.equal(one.status, 403);
  assert.equal(one.body.code, "PLANT_NOT_ALLOWED");

  const list = await call("GET", "/stock-adjustments", plant1Token);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.ok(!JSON.stringify(list.body).includes(ownerAdjustmentInPlant2), "plant 2 document must not appear in plant 1's list");

  const ownerList = await call("GET", "/stock-adjustments", ownerToken);
  assert.ok(JSON.stringify(ownerList.body).includes(ownerAdjustmentInPlant2), "management sees every plant");
});

test("reads: stores are shared masters, so a plant user can see the receiving plant's stores", async () => {
  const r = await call("GET", "/warehouses", plant1Token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(JSON.stringify(r.body).includes(w2));
});
