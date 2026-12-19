// Material requests (migration 058): the planner asks for material on a job card, the approval matrix approves it,
// and only the store keeper issues it. The planner cannot issue material directly.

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
let raw: string;
let wip: string;
let comp: string;
let other: string;
let job: string;
let planner: string;
let approver: string;
let store: string;
let shopOnly: string;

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
  companyCode = `MR-${tag}`;
  company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Material Req Co','33') RETURNING company_id`, [companyCode])).rows[0].company_id;
  plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  const fy = (await db.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [company])).rows[0].fy_id;
  const uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id;
  const fg = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'FG-1','Finished',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  comp = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-1','Component',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  other = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-2','Not on job',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  raw = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'RAW','RAW','Raw') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  wip = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'WIP','WIP','WIP') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  const bomId = (await db.query(`INSERT INTO bom_header (company_id,parent_item_id) VALUES ($1,$2) RETURNING bom_id`, [company, fg])).rows[0].bom_id;
  const ver = (await db.query(`INSERT INTO bom_version (bom_id,revision,status) VALUES ($1,1,'DRAFT') RETURNING bom_version_id`, [bomId])).rows[0].bom_version_id;
  const po = (await db.query(`INSERT INTO production_order (company_id,plant_id,fy_id,doc_number,doc_date,item_id,bom_version_id,planned_qty,status)
     VALUES ($1,$2,$3,'PO/1','2026-12-11',$4,$5,500,'APPROVED') RETURNING production_order_id`, [company, plant, fy, fg, ver])).rows[0].production_order_id;
  job = (await db.query(`INSERT INTO job_card (company_id,plant_id,fy_id,doc_number,production_order_id,bom_version_id,qty,pending_qty,status)
     VALUES ($1,$2,$3,'JC/1',$4,$5,500,500,'RELEASED') RETURNING job_card_id`, [company, plant, fy, po, ver])).rows[0].job_card_id;
  await db.query(`INSERT INTO job_card_material (job_card_id,component_item_id,uom_id,qty_per_unit,required_qty) VALUES ($1,$2,$3,3,1500)`, [job, comp, uom]);
  await db.query(`INSERT INTO approval_setting (company_id, section, enabled, threshold_value, levels) VALUES ($1,'MATERIAL_REQUEST',true,0,1)`, [company]);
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
  const approveRole = await mkRole("APPROVER", ["PRODUCTION.VIEW", "PRODUCTION.PLAN", "ITEM.VIEW"]);
  const storeRole = await mkRole("STORE", ["PRODUCTION.VIEW", "STORE.ISSUE", "STORE.CONFIRM", "WAREHOUSE.VIEW", "ITEM.VIEW"]);
  const shopRole = await mkRole("SHOP", ["PRODUCTION.VIEW", "PRODUCTION.ENTRY", "PRODUCTION.ISSUE"]);
  planner = await mkUser("planner", planRole);
  approver = await mkUser("approver", approveRole);
  store = await mkUser("store", storeRole);
  shopOnly = await mkUser("shop", shopRole);
  await db.query(`INSERT INTO approval_grant (company_id, user_id, approval_type) VALUES ($1,$2,'MATERIAL_REQUEST')`, [company, approver]);

  await db.query(`SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',3000,'RECEIPT',gen_random_uuid(),NULL,gen_random_uuid(),NULL,$5,false,6000)`,
    [company, plant, raw, comp, store]);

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

let requestId: string;
let tPlanner: string, tApprover: string, tStore: string, tShop: string;

test("the planner asks for 500 of the component on the job; it is recorded as REQUESTED with an MR number", async () => {
  tPlanner = await login("planner");
  const r = await call("POST", `/job-cards/${job}/material-requests`, tPlanner, { item_id: comp, qty: "500", reason: "cut batch 1" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.status, "REQUESTED");
  assert.match(r.body.doc_number, /^MR/);
  requestId = r.body.request_id;
});

test("a request above what is still needed on the job is refused", async () => {
  const r = await call("POST", `/job-cards/${job}/material-requests`, tPlanner, { item_id: comp, qty: "1100" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "BUSINESS_RULE");
});

test("several items go in one request; if one line is over the limit, nothing in the request is saved", async () => {
  const before = Number((await db.query(`SELECT COUNT(*)::int AS n FROM material_request WHERE job_card_id = $1`, [job])).rows[0].n);
  const ok = await call("POST", `/job-cards/${job}/material-requests`, tPlanner, { lines: [{ item_id: comp, qty: "200" }, { item_id: comp, qty: "300" }] });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(ok.body.requests.length, 2, "one request per line");
  const mid = Number((await db.query(`SELECT COUNT(*)::int AS n FROM material_request WHERE job_card_id = $1`, [job])).rows[0].n);
  assert.equal(mid, before + 2);
  const bad = await call("POST", `/job-cards/${job}/material-requests`, tPlanner, { lines: [{ item_id: comp, qty: "300" }, { item_id: comp, qty: "300" }] });
  assert.equal(bad.status, 400, "the second line is over what is left after the first");
  const after = Number((await db.query(`SELECT COUNT(*)::int AS n FROM material_request WHERE job_card_id = $1`, [job])).rows[0].n);
  assert.equal(after, mid, "a refused batch saves nothing");
});

test("an item that is not a material on the job cannot be requested", async () => {
  const r = await call("POST", `/job-cards/${job}/material-requests`, tPlanner, { item_id: other, qty: "1" });
  assert.equal(r.status, 400);
});

test("the store cannot issue a request that has not been approved", async () => {
  tStore = await login("store");
  const r = await call("POST", `/material-requests/${requestId}/issue`, tStore,
    { raw_warehouse_id: raw, wip_warehouse_id: wip, qty: "100" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "BUSINESS_RULE");
});

test("the planner cannot approve a request they raised themselves", async () => {
  const r = await call("POST", `/material-requests/${requestId}/approve`, tPlanner, {});
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "SAME_USER_APPROVAL");
});

test("an approver with the grant approves; the request becomes APPROVED", async () => {
  tApprover = await login("approver");
  const r = await call("POST", `/material-requests/${requestId}/approve`, tApprover, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, "APPROVED");
});

test("the planner cannot issue material directly to the job (store only)", async () => {
  const r = await call("POST", `/job-cards/${job}/issues`, tPlanner,
    { raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: comp, qty: "100" });
  assert.equal(r.status, 403);
});

test("a shop user with PRODUCTION.ISSUE but no store right cannot issue against a request", async () => {
  tShop = await login("shop");
  const r = await call("POST", `/material-requests/${requestId}/issue`, tShop,
    { raw_warehouse_id: raw, wip_warehouse_id: wip, qty: "100" });
  assert.equal(r.status, 403);
});

test("the shop starts the job, so material can be issued to a running process", async () => {
  const r = await call("POST", `/job-cards/${job}/entries`, tShop, { entry_type: "START" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
});

test("the store issues 200 against the request; it stays APPROVED with 300 to go", async () => {
  const r = await call("POST", `/material-requests/${requestId}/issue`, tStore,
    { raw_warehouse_id: raw, wip_warehouse_id: wip, qty: "200" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const list = await call("GET", `/job-cards/${job}/material-requests`, tStore);
  const row = list.body.find((x: { request_id: string }) => x.request_id === requestId);
  assert.equal(row.status, "APPROVED");
  assert.equal(Number(row.issued_qty), 200);
  assert.equal(Number(row.outstanding_qty), 300);
});

test("the store cannot issue more than is left on the request", async () => {
  const r = await call("POST", `/material-requests/${requestId}/issue`, tStore,
    { raw_warehouse_id: raw, wip_warehouse_id: wip, qty: "301" });
  assert.equal(r.status, 400);
});

test("the store issues the rest; the request is COMPLETE", async () => {
  const r = await call("POST", `/material-requests/${requestId}/issue`, tStore,
    { raw_warehouse_id: raw, wip_warehouse_id: wip, qty: "300" });
  assert.equal(r.status, 201);
  const list = await call("GET", `/material-requests`, tStore);
  const row = list.body.find((x: { request_id: string }) => x.request_id === requestId);
  assert.equal(row.status, "COMPLETE");
});

test("a rejected request needs a reason and cannot then be issued", async () => {
  const r2 = await call("POST", `/job-cards/${job}/material-requests`, tPlanner, { item_id: comp, qty: "10" });
  assert.equal(r2.status, 201);
  const noReason = await call("POST", `/material-requests/${r2.body.request_id}/reject`, tApprover, {});
  assert.equal(noReason.status, 400);
  const rej = await call("POST", `/material-requests/${r2.body.request_id}/reject`, tApprover, { reason: "not needed" });
  assert.equal(rej.status, 200);
  assert.equal(rej.body.status, "REJECTED");
  const issue = await call("POST", `/material-requests/${r2.body.request_id}/issue`, tStore,
    { raw_warehouse_id: raw, wip_warehouse_id: wip, qty: "10" });
  assert.equal(issue.status, 400);
});
