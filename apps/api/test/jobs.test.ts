// Job endpoints (migrations 009 to 011): list, materials, status changes, and the shop flow over HTTP.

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
let fgStore: string;
let comp: string;
let job: string;
let token: string;
let viewerToken: string;

async function call(method: string, path: string, t?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}), ...(method === "POST" || method === "PATCH" ? { "idempotency-key": randomUUID() } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 8 });
  const tag = randomUUID().slice(0, 8);
  companyCode = `JA-${tag}`;
  company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Jobs API Co','33') RETURNING company_id`, [companyCode])).rows[0].company_id;
  plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  const fy = (await db.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [company])).rows[0].fy_id;
  const uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id;
  const fg = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'FG-1','Finished',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  comp = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-1','Component',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  raw = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'RAW','RAW','Raw') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  wip = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'WIP','WIP','WIP') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  fgStore = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'FG','FINISHED','FG') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  const bomId = (await db.query(`INSERT INTO bom_header (company_id,parent_item_id) VALUES ($1,$2) RETURNING bom_id`, [company, fg])).rows[0].bom_id;
  const ver = (await db.query(`INSERT INTO bom_version (bom_id,revision,status) VALUES ($1,1,'DRAFT') RETURNING bom_version_id`, [bomId])).rows[0].bom_version_id;
  const po = (await db.query(`INSERT INTO production_order (company_id,plant_id,fy_id,doc_number,doc_date,item_id,bom_version_id,planned_qty,status)
     VALUES ($1,$2,$3,'PO/1','2026-12-11',$4,$5,500,'APPROVED') RETURNING production_order_id`, [company, plant, fy, fg, ver])).rows[0].production_order_id;
  job = (await db.query(`INSERT INTO job_card (company_id,plant_id,fy_id,doc_number,production_order_id,bom_version_id,qty,pending_qty,status)
     VALUES ($1,$2,$3,'JC/1',$4,$5,500,500,'RELEASED') RETURNING job_card_id`, [company, plant, fy, po, ver])).rows[0].job_card_id;
  await db.query(`INSERT INTO job_card_material (job_card_id,component_item_id,uom_id,qty_per_unit,required_qty) VALUES ($1,$2,$3,3,1500)`, [job, comp, uom]);

  const hash = await hashPassword(PASSWORD);
  const shopRole = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'SHOP','Shop') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('PRODUCTION.VIEW','JOB_COST.VIEW','PRODUCTION.ENTRY','PRODUCTION.ISSUE','STORE.ISSUE','PRODUCTION.RETURN','PRODUCTION.PRODUCE','ITEM.VIEW')`, [shopRole]);
  const viewerRole = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'VIEWER','Viewer') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = 'PRODUCTION.VIEW'`, [viewerRole]);
  const shopUser = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'shop','Shop',$2) RETURNING user_id`, [company, hash])).rows[0].user_id;
  const viewerUser = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'viewer','Viewer',$2) RETURNING user_id`, [company, hash])).rows[0].user_id;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [shopUser, shopRole, plant]);
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [viewerUser, viewerRole, plant]);
  await db.query(`SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',3000,'RECEIPT',gen_random_uuid(),NULL,gen_random_uuid(),NULL,$5,false,6000)`,
    [company, plant, raw, comp, shopUser]);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  token = (await call("POST", "/auth/login", undefined, { company: companyCode, username: "shop", password: PASSWORD })).body.token;
  viewerToken = (await call("POST", "/auth/login", undefined, { company: companyCode, username: "viewer", password: PASSWORD })).body.token;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("the job list shows the released job; a viewer can see it", async () => {
  const r = await call("GET", "/job-cards", viewerToken);
  assert.equal(r.status, 200);
  assert.ok(r.body.some((j: { job_card_id: string; status: string }) => j.job_card_id === job && j.status === "RELEASED"));
});

test("shop flow: start, issue 200, pause; issue while paused is refused; the balance shows 200 outstanding", async () => {
  const start = await call("POST", `/job-cards/${job}/entries`, token, { entry_type: "START" }, { "idempotency-key": randomUUID() });
  assert.equal(start.status, 201);
  assert.equal(start.body.job_status, "IN_PROGRESS");

  const issue = await call("POST", `/job-cards/${job}/issues`, token,
    { raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: comp, qty: "200" }, { "idempotency-key": randomUUID() });
  assert.equal(issue.status, 201);

  const pause = await call("POST", `/job-cards/${job}/entries`, token, { entry_type: "PAUSE" });
  assert.equal(pause.status, 201);

  const paused = await call("POST", `/job-cards/${job}/issues`, token,
    { raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: comp, qty: "10" });
  assert.equal(paused.status, 400);
  assert.equal(paused.body.code, "PROCESS_NOT_RUNNING");

  const mats = await call("GET", `/job-cards/${job}/materials`, token);
  assert.equal(mats.status, 200);
  assert.equal(mats.body[0].outstanding_qty, "200.000");
  assert.equal(mats.body[0].issued_value, "400.00");
});

test("a user without PRODUCTION.ENTRY cannot change job status (403)", async () => {
  const r = await call("POST", `/job-cards/${job}/entries`, viewerToken, { entry_type: "RESUME" });
  assert.equal(r.status, 403);
});

test("an unknown entry type is refused with 400 VALIDATION", async () => {
  const r = await call("POST", `/job-cards/${job}/entries`, token, { entry_type: "BREAK" });
  assert.equal(r.status, 400);
});

test("output: resume, produce 60 (180 consumed at 2.00 = 360.00); the cost summary shows it", async () => {
  assert.equal((await call("POST", `/job-cards/${job}/entries`, token, { entry_type: "RESUME" })).status, 201);
  const out = await call("POST", `/job-cards/${job}/outputs`, token,
    { output_type: "PRODUCED", qty: "60", wip_warehouse_id: wip, fg_warehouse_id: fgStore }, { "idempotency-key": randomUUID() });
  assert.equal(out.status, 201);
  assert.equal(out.body.material_value, "360.00");
  const cost = await call("GET", `/job-cards/${job}/cost`, token);
  assert.equal(cost.status, 200);
  assert.equal(cost.body.material_consumed, "360.00");
  assert.equal(cost.body.finished_goods_value, "360.00");
});

test("output: producing more material than the shop floor holds is refused (MATERIAL_SHORT_AT_SHOP)", async () => {
  const r = await call("POST", `/job-cards/${job}/outputs`, token,
    { output_type: "PRODUCED", qty: "100", wip_warehouse_id: wip, fg_warehouse_id: fgStore });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "MATERIAL_SHORT_AT_SHOP");
});
