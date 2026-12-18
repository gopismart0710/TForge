// Stage 9: approval matrix by section. Off by default; when on, a document above the threshold needs the
// set number of different approvers (granted for the section) before it posts. The maker cannot approve.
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
let CODE: string;
let companyId: string;
let plant: string;
let fy: string;
let w1: string;
let item: string;
let ownerToken: string;
let makerToken: string;
let approver1Token: string;
let approver2Token: string;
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

async function login(username: string): Promise<string> {
  const r = await call("POST", "/auth/login", undefined, { company: CODE, username, password: PASSWORD });
  assert.equal(r.status, 200, `login ${username}: ${JSON.stringify(r.body)}`);
  return r.body.token as string;
}

async function newAdjustment(qty: string, unitCost: string): Promise<string> {
  const r = await call("POST", "/stock-adjustments", makerToken, {
    plant_id: plant, fy_id: fy, doc_date: "2026-12-16",
    lines: [{ warehouse_id: w1, item_id: item, qty, unit_cost: unitCost, reason_code: "FOUND" }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.adjustment_id ?? r.body.id;
}

async function statusOf(id: string): Promise<string> {
  return (await db.query(`SELECT status FROM stock_adjustment WHERE adjustment_id = $1`, [id])).rows[0].status;
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  CODE = `APM-${randomUUID().slice(0, 6)}`;
  companyId = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Approval Co','33') RETURNING company_id`, [CODE])).rows[0].company_id;
  plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [companyId])).rows[0].plant_id;
  fy = (await db.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [companyId])).rows[0].fy_id;
  w1 = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'W1','RAW','Store 1') RETURNING warehouse_id`, [companyId, plant])).rows[0].warehouse_id;
  const uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [companyId])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [companyId])).rows[0].category_id;
  item = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-APM','Matrix item',$2,$3) RETURNING item_id`, [companyId, cat, uom])).rows[0].item_id;

  const adjRole = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'STOCK','Stock') RETURNING role_id`, [companyId])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('STOCK_ADJ.VIEW','STOCK_ADJ.CREATE')`, [adjRole]);
  const ownerRole = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'OWNER','Owner') RETURNING role_id`, [companyId])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('ADMIN.MANAGE','STOCK_ADJ.VIEW')`, [ownerRole]);

  const hash = await hashPassword(PASSWORD);
  const mk = async (username: string) => (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [companyId, username, hash])).rows[0].user_id;
  const maker = await mk("maker");
  const a1 = await mk("approver1");
  const a2 = await mk("approver2");
  const clerk = await mk("clerk");
  const owner = await mk("owner");
  for (const [u, r] of [[maker, adjRole], [a1, adjRole], [a2, adjRole], [clerk, adjRole], [owner, ownerRole]] as const) {
    await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [u, r, plant]);
  }
  // Only approver1 and approver2 are granted the stock adjustment section.
  for (const u of [a1, a2]) {
    await db.query(`INSERT INTO approval_grant (company_id, user_id, approval_type, granted_by) VALUES ($1,$2,'STOCK_ADJUSTMENT',$2)`, [companyId, u]);
  }

  ownerToken = await login("owner");
  makerToken = await login("maker");
  approver1Token = await login("approver1");
  approver2Token = await login("approver2");
  clerkToken = await login("clerk");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("the matrix is off by default for every section", async () => {
  const r = await call("GET", "/approval-settings", ownerToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.length, 5);
  // Stock sections are off by default; material requests are on from the start (threshold 0, every request approved).
  const materials = r.body.find((x: { section: string }) => x.section === "MATERIAL_REQUEST");
  assert.equal(materials.enabled, true);
  const pOrders = r.body.find((x: { section: string }) => x.section === "PRODUCTION_ORDER");
  assert.equal(pOrders.enabled, true);
  assert.ok(r.body.filter((x: { section: string }) => !["MATERIAL_REQUEST", "PRODUCTION_ORDER"].includes(x.section)).every((x: { enabled: boolean }) => x.enabled === false));
});

test("only management can change the matrix", async () => {
  const r = await call("PUT", "/approval-settings/STOCK_ADJUSTMENT", makerToken, { enabled: true, threshold_value: 100, levels: 2 });
  assert.equal(r.status, 403);
});

test("management sets stock adjustments: on, above 100, two approvers", async () => {
  const r = await call("PUT", "/approval-settings/STOCK_ADJUSTMENT", ownerToken, { enabled: true, threshold_value: 100, levels: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.levels, 2);
  const audit = (await db.query(`SELECT count(*)::int AS n FROM audit_log WHERE company_id = $1 AND entity_type = 'approval_setting'`, [companyId])).rows[0].n;
  assert.ok(audit >= 1);
});

test("an adjustment above the threshold needs two different approvers before it posts", async () => {
  const id = await newAdjustment("10", "50"); // value 500
  const first = await call("POST", `/stock-adjustments/${id}/approve`, approver1Token);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.approval.state, "AWAITING_APPROVAL");
  assert.equal(first.body.approval.signed_level, 1);
  assert.equal(await statusOf(id), "DRAFT");

  const again = await call("POST", `/stock-adjustments/${id}/approve`, approver1Token);
  assert.equal(again.status, 400);
  assert.equal(again.body.code, "ALREADY_APPROVED");

  const maker = await call("POST", `/stock-adjustments/${id}/approve`, makerToken);
  assert.equal(maker.status, 400);
  assert.equal(maker.body.code, "SAME_USER_APPROVAL");
  const second = await call("POST", `/stock-adjustments/${id}/approve`, approver2Token);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(await statusOf(id), "POSTED");
});

test("an adjustment below the threshold posts on a single approval as before", async () => {
  const id = await newAdjustment("1", "50"); // value 50
  const r = await call("POST", `/stock-adjustments/${id}/approve`, approver1Token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await statusOf(id), "POSTED");
});

test("a user without the section grant cannot sign an adjustment above the threshold", async () => {
  const id = await newAdjustment("10", "50");
  const r = await call("POST", `/stock-adjustments/${id}/approve`, clerkToken);
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "APPROVAL_NOT_GRANTED");
  assert.equal(await statusOf(id), "DRAFT");
});

test("the maker cannot approve their own document above the threshold", async () => {
  const id = await newAdjustment("10", "50");
  const r = await call("POST", `/stock-adjustments/${id}/approve`, makerToken);
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "SAME_USER_APPROVAL");
});
