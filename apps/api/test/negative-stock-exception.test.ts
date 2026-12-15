// Stage 5 part 1: negative stock exception requests. Only the admin role decides them, and the requester cannot approve their own request.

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
let companyCode: string;
let company: string;
let warehouse: string;
let item: string;
let requesterToken: string;
let adminToken: string;

async function call(method: string, path: string, t?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(t ? { authorization: `Bearer ${t}` } : {}),
      ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function login(username: string) {
  const res = await fetch(base + "/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ company: companyCode, username, password: PASSWORD }),
  });
  return (await res.json()).token as string;
}

const VALID = { source_doc_type: "JOB_CARD_ISSUE", source_doc_id: randomUUID(), reason: "Line stopped; material already consumed on the floor" };

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 8 });
  const tag = randomUUID().slice(0, 8);
  companyCode = `NS-${tag}`;
  company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Negative Stock Co','33') RETURNING company_id`, [companyCode])).rows[0].company_id;
  const plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  const uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id;
  item = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-1','Component',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  warehouse = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'RAW','RAW','Raw') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;

  const hash = await hashPassword(PASSWORD);
  const reqRole = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'REQUESTER','Requester') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code='STOCK_NEG.REQUEST'`, [reqRole]);
  const adminRole = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'ADMIN','Admin') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('STOCK_NEG.REQUEST','STOCK_NEG.APPROVE')`, [adminRole]);
  const requester = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'requester','Requester',$2) RETURNING user_id`, [company, hash])).rows[0].user_id;
  const approver = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'approver','Approver',$2) RETURNING user_id`, [company, hash])).rows[0].user_id;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [requester, reqRole, plant]);
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [approver, adminRole, plant]);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  requesterToken = await login("requester");
  adminToken = await login("approver");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("a requester raises a negative stock request; it waits as REQUESTED", async () => {
  const r = await call("POST", "/negative-stock-exceptions", requesterToken, { warehouse_id: warehouse, item_id: item, qty: "5", ...VALID });
  assert.equal(r.status, 201);
  assert.equal(r.body.status, "REQUESTED");
});

test("the requester cannot approve their own request, and an approver cannot approve a request they raised", async () => {
  const created = await call("POST", "/negative-stock-exceptions", requesterToken, { warehouse_id: warehouse, item_id: item, qty: "2", ...VALID });
  const denied = await call("POST", `/negative-stock-exceptions/${created.body.exception_id}/approve`, requesterToken);
  assert.equal(denied.status, 403);

  const own = await call("POST", "/negative-stock-exceptions", adminToken, { warehouse_id: warehouse, item_id: item, qty: "1", ...VALID });
  const refused = await call("POST", `/negative-stock-exceptions/${own.body.exception_id}/approve`, adminToken);
  assert.equal(refused.status, 400);
  assert.equal(refused.body.code, "SAME_USER_APPROVAL");
});

test("the admin approves another person's request; it shows as APPROVED with the decider", async () => {
  const created = await call("POST", "/negative-stock-exceptions", requesterToken, { warehouse_id: warehouse, item_id: item, qty: "3", ...VALID });
  const approved = await call("POST", `/negative-stock-exceptions/${created.body.exception_id}/approve`, adminToken);
  assert.equal(approved.status, 200);
  assert.equal(approved.body.status, "APPROVED");
  const list = (await call("GET", "/negative-stock-exceptions", requesterToken)).body;
  const row = list.find((x: { exception_id: string }) => x.exception_id === created.body.exception_id);
  assert.equal(row.decided_by, "Approver");
  assert.equal(row.requested_by, "Requester");
});

test("a request can be decided only once", async () => {
  const created = await call("POST", "/negative-stock-exceptions", requesterToken, { warehouse_id: warehouse, item_id: item, qty: "4", ...VALID });
  await call("POST", `/negative-stock-exceptions/${created.body.exception_id}/approve`, adminToken);
  const again = await call("POST", `/negative-stock-exceptions/${created.body.exception_id}/reject`, adminToken);
  assert.equal(again.status, 400);
  assert.equal(again.body.code, "EXCEPTION_NOT_REQUESTED");
});

test("the admin can reject a request, and it stays rejected", async () => {
  const created = await call("POST", "/negative-stock-exceptions", requesterToken, { warehouse_id: warehouse, item_id: item, qty: "6", ...VALID });
  const r = await call("POST", `/negative-stock-exceptions/${created.body.exception_id}/reject`, adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.body.status, "REJECTED");
});

test("a request needs a valid source, a positive quantity and a reason", async () => {
  const badSource = await call("POST", "/negative-stock-exceptions", requesterToken, { warehouse_id: warehouse, item_id: item, qty: "1", source_doc_type: "PURCHASE", source_doc_id: randomUUID(), reason: "x" });
  assert.equal(badSource.status, 400);
  const noReason = await call("POST", "/negative-stock-exceptions", requesterToken, { warehouse_id: warehouse, item_id: item, qty: "1", source_doc_type: "JOB_CARD_ISSUE", source_doc_id: randomUUID(), reason: "   " });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, "REASON_REQUIRED");
  const zero = await call("POST", "/negative-stock-exceptions", requesterToken, { warehouse_id: warehouse, item_id: item, qty: "0", ...VALID });
  assert.equal(zero.status, 400);
});

test("deciding an unknown request is refused", async () => {
  const r = await call("POST", `/negative-stock-exceptions/${randomUUID()}/approve`, adminToken);
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "EXCEPTION_NOT_FOUND");
});
