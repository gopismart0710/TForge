// Production order approval (migration 059): a new order is SUBMITTED, job cards can be cut only after an approver approves it.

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
let plant: string;
let fy: string;
let uom: string;
let fg: string;
let ver: string;
let order: string;
let planner: string;
let approver: string;
let bystander: string;

async function call(method: string, path: string, t?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}), ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 8 });
  const tag = randomUUID().slice(0, 8);
  companyCode = `PO-${tag}`;
  company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Prod Approval Co','33') RETURNING company_id`, [companyCode])).rows[0].company_id;
  plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  fy = (await db.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [company])).rows[0].fy_id;
  uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'FG','Finished','FINISHED') RETURNING category_id`, [company])).rows[0].category_id;
  fg = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'FG-1','Finished',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  const bomId = (await db.query(`INSERT INTO bom_header (company_id,parent_item_id) VALUES ($1,$2) RETURNING bom_id`, [company, fg])).rows[0].bom_id;
  ver = (await db.query(`INSERT INTO bom_version (bom_id,revision,status,approved_at) VALUES ($1,1,'APPROVED',now()) RETURNING bom_version_id`, [bomId])).rows[0].bom_version_id;

  const hash = await hashPassword(PASSWORD);
  const mkRole = async (code: string, perms: string[]) => {
    const roleId = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,$2,$2) RETURNING role_id`, [company, code])).rows[0].role_id;
    await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = ANY($2)`, [roleId, perms]);
    return roleId;
  };
  const mkUser = async (name: string, roleId: string) => {
    const u = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [company, name, hash])).rows[0].user_id;
    await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [u, roleId, plant]);
    return u as string;
  };
  const planRole = await mkRole("PLANNER", ["PRODUCTION.VIEW", "PRODUCTION.PLAN", "ITEM.VIEW", "WAREHOUSE.VIEW"]);
  planner = await mkUser("planner", planRole);
  approver = await mkUser("approver", planRole);
  bystander = await mkUser("bystander", planRole);
  await db.query(`INSERT INTO approval_grant (company_id, user_id, approval_type) VALUES ($1,$2,'PRODUCTION_ORDER')`, [company, approver]);

  order = (await db.query(`INSERT INTO production_order (company_id,plant_id,fy_id,doc_number,doc_date,item_id,bom_version_id,planned_qty,status,created_by)
     VALUES ($1,$2,$3,'PO/1','2026-12-18',$4,$5,100,'SUBMITTED',$6) RETURNING production_order_id`, [company, plant, fy, fg, ver, planner])).rows[0].production_order_id;

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

async function login(username: string) {
  return (await call("POST", "/auth/login", undefined, { company: companyCode, username, password: PASSWORD })).body.token as string;
}

test("a submitted production order cannot have job cards cut from it yet", async () => {
  const t = await login("planner");
  const r = await call("POST", "/job-cards", t, { production_order_id: order, qty: "10" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "BUSINESS_RULE");
});

test("the creator cannot approve their own production order", async () => {
  const t = await login("planner");
  const r = await call("POST", `/production-orders/${order}/approve`, t, {});
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "SAME_USER_APPROVAL");
});

test("a user outside the approval matrix cannot approve (403)", async () => {
  const t = await login("bystander");
  const r = await call("POST", `/production-orders/${order}/approve`, t, {});
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "APPROVAL_NOT_GRANTED");
});

test("an approver with the grant approves; the order becomes APPROVED (matrix on by default)", async () => {
  const t = await login("approver");
  const r = await call("POST", `/production-orders/${order}/approve`, t, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, "APPROVED");
  const row = (await db.query(`SELECT status FROM production_order WHERE production_order_id = $1`, [order])).rows[0];
  assert.equal(row.status, "APPROVED");
});

test("approving an order that is already approved is refused", async () => {
  const t = await login("approver");
  const r = await call("POST", `/production-orders/${order}/approve`, t, {});
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "BUSINESS_RULE");
});
