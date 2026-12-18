// Shop-floor issue API tests (migration 009): success, refusal while paused, permission denial.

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
let job: string;
let po: string;
let shopToken: string;
let viewerToken: string;

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...(method === "POST" || method === "PATCH" ? { "idempotency-key": randomUUID() } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 8 });
  const tag = randomUUID().slice(0, 8);
  companyCode = `SA-${tag}`;
  company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Shop API Co','33') RETURNING company_id`, [companyCode])).rows[0].company_id;
  plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  const fy = (await db.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [company])).rows[0].fy_id;
  const uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id;
  const fg = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'FG-1','Finished',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  comp = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-1','Component',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  raw = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'RAW','RAW','Raw') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  wip = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'WIP','WIP','WIP') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  const bomId = (await db.query(`INSERT INTO bom_header (company_id,parent_item_id) VALUES ($1,$2) RETURNING bom_id`, [company, fg])).rows[0].bom_id;
  const ver = (await db.query(`INSERT INTO bom_version (bom_id,revision,status) VALUES ($1,1,'DRAFT') RETURNING bom_version_id`, [bomId])).rows[0].bom_version_id;
  po = (await db.query(`INSERT INTO production_order (company_id,plant_id,fy_id,doc_number,doc_date,item_id,bom_version_id,planned_qty,status)
     VALUES ($1,$2,$3,'PO/1','2026-12-11',$4,$5,500,'APPROVED') RETURNING production_order_id`, [company, plant, fy, fg, ver])).rows[0].production_order_id;
  job = (await db.query(`INSERT INTO job_card (company_id,plant_id,fy_id,doc_number,production_order_id,bom_version_id,qty,pending_qty,status)
     VALUES ($1,$2,$3,'JC/1',$4,$5,500,500,'IN_PROGRESS') RETURNING job_card_id`, [company, plant, fy, po, ver])).rows[0].job_card_id;
  await db.query(`INSERT INTO job_card_material (job_card_id,component_item_id,uom_id,qty_per_unit,required_qty) VALUES ($1,$2,$3,3,1500)`, [job, comp, uom]);

  const hash = await hashPassword(PASSWORD);
  const shopRole = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'SHOP','Shop') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('PRODUCTION.ISSUE','STORE.ISSUE','PRODUCTION.RETURN')`, [shopRole]);
  const viewerRole = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'VIEWER','Viewer') RETURNING role_id`, [company])).rows[0].role_id;
  const shopUser = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'shop','Shop','${hash}') RETURNING user_id`, [company])).rows[0].user_id;
  const viewerUser = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'viewer','Viewer','${hash}') RETURNING user_id`, [company])).rows[0].user_id;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [shopUser, shopRole, plant]);
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [viewerUser, viewerRole, plant]);
  await db.query(`SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',3000,'RECEIPT',gen_random_uuid(),NULL,gen_random_uuid(),NULL,$5,false,6000)`,
    [company, plant, raw, comp, shopUser]);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  shopToken = (await call("POST", "/auth/login", undefined, { company: companyCode, username: "shop", password: PASSWORD })).body.token;
  viewerToken = (await call("POST", "/auth/login", undefined, { company: companyCode, username: "viewer", password: PASSWORD })).body.token;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

const issueBody = (qty: string) => ({ raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: comp, qty });

test("the shop issues 300 to a running job; the value is returned and recorded", async () => {
  await db.query(`INSERT INTO production_entry (job_card_id,production_order_id,entry_type,posting_key) VALUES ($1,$2,'START',gen_random_uuid())`, [job, po]);
  const r = await call("POST", `/job-cards/${job}/issues`, shopToken, issueBody("300"), { "idempotency-key": randomUUID() });
  assert.equal(r.status, 201);
  assert.equal(r.body.issued_value, "600.00");
});

test("a paused job refuses issues with PROCESS_NOT_RUNNING", async () => {
  await db.query(`INSERT INTO production_entry (job_card_id,production_order_id,entry_type,posting_key) VALUES ($1,$2,'PAUSE',gen_random_uuid())`, [job, po]);
  const r = await call("POST", `/job-cards/${job}/issues`, shopToken, issueBody("10"));
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "PROCESS_NOT_RUNNING");
});

test("a user without PRODUCTION.ISSUE is refused (403) and nothing moves", async () => {
  const before = await db.query(`SELECT on_hand_qty::text AS q FROM stock_balance WHERE warehouse_id=$1 AND item_id=$2`, [raw, comp]);
  const r = await call("POST", `/job-cards/${job}/issues`, viewerToken, issueBody("10"));
  assert.equal(r.status, 403);
  const after = await db.query(`SELECT on_hand_qty::text AS q FROM stock_balance WHERE warehouse_id=$1 AND item_id=$2`, [raw, comp]);
  assert.equal(after.rows[0].q, before.rows[0].q);
});

test("return: 100 of the 300 issued comes back to RAW at 2.00 each (200.00); more than outstanding is refused", async () => {
  const ok = await call("POST", `/job-cards/${job}/returns`, shopToken,
    { raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: comp, qty: "100" }, { "idempotency-key": randomUUID() });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.returned_value, "200.00");
  const over = await call("POST", `/job-cards/${job}/returns`, shopToken,
    { raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: comp, qty: "201" });
  assert.equal(over.status, 400);
  assert.equal(over.body.code, "RETURN_EXCEEDS_ISSUED");
});
