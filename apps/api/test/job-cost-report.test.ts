// Stage 5C: job cost report across jobs and cost per operation. The figures must match the single-job cost endpoint.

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
let job1: string;
let job2: string;
let opCut: string;
let opWeld: string;
let token: string;

async function call(method: string, path: string, t?: string) {
  const res = await fetch(base + path, {
    method,
    headers: t ? { authorization: `Bearer ${t}` } : {},
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 8 });
  const tag = randomUUID().slice(0, 8);
  companyCode = `JC-${tag}`;
  company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Job Cost Co','33') RETURNING company_id`, [companyCode])).rows[0].company_id;
  const plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  const fy = (await db.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [company])).rows[0].fy_id;
  const uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id;
  const fg = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'FG-1','Finished',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  const comp = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-1','Component',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  const raw = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'RAW','RAW','Raw') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  const fgStore = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'FG','FINISHED','FG') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  const bomId = (await db.query(`INSERT INTO bom_header (company_id,parent_item_id) VALUES ($1,$2) RETURNING bom_id`, [company, fg])).rows[0].bom_id;
  const ver = (await db.query(`INSERT INTO bom_version (bom_id,revision,status) VALUES ($1,1,'DRAFT') RETURNING bom_version_id`, [bomId])).rows[0].bom_version_id;
  const po = (await db.query(`INSERT INTO production_order (company_id,plant_id,fy_id,doc_number,doc_date,item_id,bom_version_id,planned_qty,status)
     VALUES ($1,$2,$3,'PO/1','2026-12-11',$4,$5,100,'APPROVED') RETURNING production_order_id`, [company, plant, fy, fg, ver])).rows[0].production_order_id;
  job1 = (await db.query(`INSERT INTO job_card (company_id,plant_id,fy_id,doc_number,production_order_id,bom_version_id,qty,pending_qty,status)
     VALUES ($1,$2,$3,'JC/1',$4,$5,50,10,'IN_PROGRESS') RETURNING job_card_id`, [company, plant, fy, po, ver])).rows[0].job_card_id;
  job2 = (await db.query(`INSERT INTO job_card (company_id,plant_id,fy_id,doc_number,production_order_id,bom_version_id,qty,pending_qty,status)
     VALUES ($1,$2,$3,'JC/2',$4,$5,50,50,'RELEASED') RETURNING job_card_id`, [company, plant, fy, po, ver])).rows[0].job_card_id;
  opCut = (await db.query(`INSERT INTO operation (company_id,code,name) VALUES ($1,'CUT','Cutting') RETURNING operation_id`, [company])).rows[0].operation_id;
  opWeld = (await db.query(`INSERT INTO operation (company_id,code,name) VALUES ($1,'WLD','Welding') RETURNING operation_id`, [company])).rows[0].operation_id;

  // Job 1: two material lines, one under each operation. Values as the shop-floor functions would have stored them.
  await db.query(`INSERT INTO job_card_material (job_card_id,component_item_id,uom_id,qty_per_unit,required_qty,issued_qty,returned_qty,consumed_qty,issued_value,returned_value,consumed_value,operation_id)
     VALUES ($1,$2,$3,3,150,100,10,90,1000.00,100.00,900.00,$4)`, [job1, comp, uom, opCut]);
  await db.query(`INSERT INTO job_card_material (job_card_id,component_item_id,uom_id,qty_per_unit,required_qty,issued_qty,returned_qty,consumed_qty,issued_value,returned_value,consumed_value,operation_id)
     VALUES ($1,$2,$3,1,50,20,0,20,200.00,0.00,200.00,$4)`, [job1, comp, uom, opWeld]);
  // Job 2: one line with nothing consumed yet, not assigned to an operation.
  await db.query(`INSERT INTO job_card_material (job_card_id,component_item_id,uom_id,qty_per_unit,required_qty,issued_qty,returned_qty,consumed_qty,issued_value,returned_value,consumed_value)
     VALUES ($1,$2,$3,2,100,30,0,0,300.00,0.00,0.00)`, [job2, comp, uom]);

  // Job 1 finished 40 units into the finished store at 25 each (value 1000.00).
  const shopUser = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'admin','Admin',$2) RETURNING user_id`, [company, await hashPassword(PASSWORD)])).rows[0].user_id;
  await db.query(`SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',3000,'RECEIPT',gen_random_uuid(),NULL,gen_random_uuid(),NULL,$5,false,6000)`,
    [company, plant, raw, comp, shopUser]);
  await db.query(`SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_FG',40,'JOB_CARD_OUTPUT',$5,NULL,gen_random_uuid(),25,$6,false,NULL)`,
    [company, plant, fgStore, fg, job1, shopUser]);

  const role = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'VIEWER','Viewer') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('PRODUCTION.VIEW','JOB_COST.VIEW')`, [role]);
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [shopUser, role, plant]);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const login = await fetch(base + "/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ company: companyCode, username: "admin", password: PASSWORD }),
  });
  token = (await login.json()).token;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("the report lists every job with its finished quantity, values and cost per finished unit", async () => {
  const r = await call("GET", "/job-cost-report", token);
  assert.equal(r.status, 200);
  const j1 = r.body.find((j: { job_card_id: string }) => j.job_card_id === job1);
  const j2 = r.body.find((j: { job_card_id: string }) => j.job_card_id === job2);
  assert.ok(j1 && j2);
  assert.equal(j1.doc_number, "JC/1");
  assert.equal(j1.item_code, "FG-1");
  assert.equal(j1.finished_qty, "40.000");
  assert.equal(j1.finished_goods_value, "1000.00");
  assert.equal(j1.material_issued, "1200.00");
  assert.equal(j1.material_returned, "100.00");
  assert.equal(j1.material_consumed, "1100.00");
  assert.equal(j1.material_at_shop_floor, "0.00");
  assert.equal(j1.material_cost_per_finished_unit, "27.50");
});

test("a job with nothing finished shows no cost per unit and its material still at the shop floor", async () => {
  const r = await call("GET", "/job-cost-report", token);
  const j2 = r.body.find((j: { job_card_id: string }) => j.job_card_id === job2);
  assert.equal(j2.finished_qty, "0");
  assert.equal(j2.material_cost_per_finished_unit, null);
  assert.equal(j2.material_at_shop_floor, "300.00");
});

test("the report agrees with the single-job cost endpoint for the same job", async () => {
  const report = (await call("GET", "/job-cost-report", token)).body.find((j: { job_card_id: string }) => j.job_card_id === job1);
  const single = (await call("GET", `/job-cards/${job1}/cost`, token)).body;
  assert.equal(report.material_issued, single.material_issued);
  assert.equal(report.material_returned, single.material_returned);
  assert.equal(report.material_consumed, single.material_consumed);
  assert.equal(report.material_at_shop_floor, single.material_at_shop_floor);
  assert.equal(report.finished_goods_value, single.finished_goods_value);
});

test("cost per operation adds back to the job total, with each operation on its own row", async () => {
  const r = await call("GET", `/job-cards/${job1}/operation-costs`, token);
  assert.equal(r.status, 200);
  const cut = r.body.operations.find((o: { operation_code: string }) => o.operation_code === "CUT");
  const weld = r.body.operations.find((o: { operation_code: string }) => o.operation_code === "WLD");
  assert.equal(cut.material_consumed, "900.00");
  assert.equal(weld.material_consumed, "200.00");
  const sumConsumed = r.body.operations.reduce((t: number, o: { material_consumed: string }) => t + Number(o.material_consumed), 0);
  assert.equal(sumConsumed.toFixed(2), r.body.total.material_consumed);
  assert.equal(r.body.total.material_consumed, "1100.00");
});

test("a job with material not tied to an operation shows it on its own row", async () => {
  const r = await call("GET", `/job-cards/${job2}/operation-costs`, token);
  assert.equal(r.status, 200);
  assert.equal(r.body.operations.length, 1);
  assert.equal(r.body.operations[0].operation_code, null);
  assert.equal(r.body.operations[0].material_at_shop_floor, "300.00");
});

test("an unknown job is reported as not found", async () => {
  const r = await call("GET", `/job-cards/${randomUUID()}/operation-costs`, token);
  assert.equal(r.status, 404);
});
