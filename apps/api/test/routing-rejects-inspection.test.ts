// Routing, part 2b: rejects and scrap per operation, inspection gate on CUT, job quantity 10.
// Mock data: finished item FG-R, components A (at CUT, 2 per unit) and B (at ASSEMBLY, 1 per unit).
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
let rejStore: string;
let scrapStore: string;
let compA: string;
let compB: string;
let fgItem: string;
let uom: string;
let opCut: string;
let opAsm: string;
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
  companyCode = `RJ-${tag}`;
  company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Routing Rejects Co','33') RETURNING company_id`, [companyCode])).rows[0].company_id;
  plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  const fy = (await db.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [company])).rows[0].fy_id;
  uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id;
  fgItem = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'FG-R','Routed finished',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  compA = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-A','Component A',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  compB = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-B','Component B',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  raw = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'RAW','RAW','Raw') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  wip = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'WIP','WIP','WIP') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  fgStore = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'FG','FINISHED','FG') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  rejStore = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'REJ','REJECTED','Rejected') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  scrapStore = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'SCR','SCRAP','Scrap') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  opCut = (await db.query(`INSERT INTO operation (company_id,code,name,inspection_required) VALUES ($1,'CUT','Cutting',true) RETURNING operation_id`, [company])).rows[0].operation_id;
  opAsm = (await db.query(`INSERT INTO operation (company_id,code,name) VALUES ($1,'ASM','Assembly') RETURNING operation_id`, [company])).rows[0].operation_id;

  const bomId = (await db.query(`INSERT INTO bom_header (company_id,parent_item_id) VALUES ($1,$2) RETURNING bom_id`, [company, fgItem])).rows[0].bom_id;
  const ver = (await db.query(`INSERT INTO bom_version (bom_id,revision,status) VALUES ($1,1,'DRAFT') RETURNING bom_version_id`, [bomId])).rows[0].bom_version_id;
  // BOM lines: A at CUT (line 1), B at ASSEMBLY (line 2). Quantities per one unit of FG-R.
  await db.query(`INSERT INTO bom_component (bom_version_id,line_no,component_item_id,qty_per_unit,uom_id,operation_id) VALUES ($1,1,$2,2,$3,$4)`, [ver, compA, uom, opCut]);
  await db.query(`INSERT INTO bom_component (bom_version_id,line_no,component_item_id,qty_per_unit,uom_id,operation_id) VALUES ($1,2,$2,1,$3,$4)`, [ver, compB, uom, opAsm]);

  const po = (await db.query(`INSERT INTO production_order (company_id,plant_id,fy_id,doc_number,doc_date,item_id,bom_version_id,planned_qty,status)
     VALUES ($1,$2,$3,'PO/R2','2026-12-11',$4,$5,10,'APPROVED') RETURNING production_order_id`, [company, plant, fy, fgItem, ver])).rows[0].production_order_id;
  job = (await db.query(`INSERT INTO job_card (company_id,plant_id,fy_id,doc_number,production_order_id,bom_version_id,qty,pending_qty,status)
     VALUES ($1,$2,$3,'JC/R2',$4,$5,10,10,'DRAFT') RETURNING job_card_id`, [company, plant, fy, po, ver])).rows[0].job_card_id;
  // Materials copied from the BOM for 10 units: A 20, B 10.
  await db.query(`INSERT INTO job_card_material (job_card_id,component_item_id,uom_id,qty_per_unit,required_qty) VALUES ($1,$2,$3,2,20)`, [job, compA, uom]);
  await db.query(`INSERT INTO job_card_material (job_card_id,component_item_id,uom_id,qty_per_unit,required_qty) VALUES ($1,$2,$3,1,10)`, [job, compB, uom]);

  const hash = await hashPassword(PASSWORD);
  const shopRole = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'SHOP','Shop') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('PRODUCTION.VIEW','JOB_COST.VIEW','PRODUCTION.ENTRY','PRODUCTION.ISSUE','STORE.ISSUE','PRODUCTION.RETURN','PRODUCTION.PRODUCE','ITEM.VIEW')`, [shopRole]);
  const viewerRole = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'VIEWER','Viewer') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = 'PRODUCTION.VIEW'`, [viewerRole]);
  const shopUser = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'shop','Shop',$2) RETURNING user_id`, [company, hash])).rows[0].user_id;
  const viewerUser = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'viewer','Viewer',$2) RETURNING user_id`, [company, hash])).rows[0].user_id;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [shopUser, shopRole, plant]);
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [viewerUser, viewerRole, plant]);
  // Stock: A 100 at 5.00 (500.00), B 100 at 3.00 (300.00) in RAW.
  await db.query(`SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',100,'RECEIPT',gen_random_uuid(),NULL,gen_random_uuid(),NULL,$5,false,500)`,
    [company, plant, raw, compA, shopUser]);
  await db.query(`SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',100,'RECEIPT',gen_random_uuid(),NULL,gen_random_uuid(),NULL,$5,false,300)`,
    [company, plant, raw, compB, shopUser]);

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

const act = (opId: string, action: string) => call("POST", `/job-cards/${job}/operations/${opId}/actions`, token, { action });

const issue = (item: string, qty: string) =>
  call("POST", `/job-cards/${job}/issues`, token, { raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: item, qty });
const outOp = (opId: string, qty: string) => call("POST", `/job-cards/${job}/operations/${opId}/outputs`, token, { qty });
const reject = (opId: string, body: Record<string, unknown>) =>
  call("POST", `/job-cards/${job}/operations/${opId}/rejects`, token, body);
const inspect = (opId: string, qty: string) => call("POST", `/job-cards/${job}/operations/${opId}/inspections`, token, { qty });
const find = (rows: Array<Record<string, string>>, code: string) => rows.find((r) => r.code === code)!;

test("release, start CUT, issue A for 20 units", async () => {
  assert.equal((await call("POST", `/job-cards/${job}/release`, token, {})).status, 200);
  assert.equal((await act(opCut, "START")).status, 201);
  const r = await issue(compA, "20");
  assert.equal(r.status, 201);
  assert.equal(r.body.issued_value, "100.00");
});

test("CUT is inspection-required: units cannot be recorded as good before they are inspected (INSPECTION_REQUIRED)", async () => {
  const r = await outOp(opCut, "2");
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "INSPECTION_REQUIRED");
});

test("a reject needs a reason (REASON_REQUIRED)", async () => {
  const r = await reject(opCut, { kind: "REJECTED", qty: "2", reason_code: " ", wip_warehouse_id: wip, store_warehouse_id: rejStore });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "REASON_REQUIRED");
});

test("rejects are not job-level output on a routed job (ROUTED_OUTPUT)", async () => {
  const r = await call("POST", `/job-cards/${job}/outputs`, token, { output_type: "REJECTED", qty: "1", remark: "test remark" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "ROUTED_OUTPUT");
});

test("CUT rejects 2 units: the rejected units carry CUT material (A 4 x 5.00 = 20.00) into the REJECTED store", async () => {
  const r = await reject(opCut, { kind: "REJECTED", qty: "2", reason_code: "BURR", wip_warehouse_id: wip, store_warehouse_id: rejStore });
  assert.equal(r.status, 201);
  assert.equal(r.body.material_value, "20.00");
});

test("rejects cannot exceed the units available at the operation (OVER_IN_QTY)", async () => {
  const r = await reject(opCut, { kind: "SCRAP", qty: "9", reason_code: "CRACK", wip_warehouse_id: wip, store_warehouse_id: scrapStore });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "OVER_IN_QTY");
});

test("inspection: 9 units is more than the 8 waiting (OVER_IN_QTY); 5 units pass", async () => {
  assert.equal((await inspect(opCut, "9")).status, 400);
  const ok = await inspect(opCut, "5");
  assert.equal(ok.status, 201);
  assert.equal(ok.body.accepted_qty, "5");
});

test("good output: 6 is more than the 5 inspected (INSPECTION_REQUIRED); 5 is accepted", async () => {
  const over = await outOp(opCut, "6");
  assert.equal(over.status, 400);
  assert.equal(over.body.code, "INSPECTION_REQUIRED");
  const ok = await outOp(opCut, "5");
  assert.equal(ok.status, 201);
  assert.equal(ok.body.good_qty, "5.000");
});

test("the 5 accepted units are good, so reserved units stop there: inspect 3 more, output 3 more; CUT good is 8", async () => {
  assert.equal((await inspect(opCut, "3")).status, 201);
  const r = await outOp(opCut, "3");
  assert.equal(r.status, 201);
  assert.equal(r.body.good_qty, "8.000");
});

test("CUT finishes: good 8 + rejected 2 = 10 units that reached it", async () => {
  const r = await act(opCut, "FINISH");
  assert.equal(r.status, 201);
  assert.equal(r.body.operation_status, "DONE");
});

test("ASSEMBLY: issue B for 8 units; scrap 1 unit (CUT and ASSEMBLY material for 1 unit: A 2 x 5 + B 1 x 3 = 13.00) to the SCRAP store", async () => {
  assert.equal((await act(opAsm, "START")).status, 201);
  assert.equal((await issue(compB, "8")).status, 201);
  const r = await reject(opAsm, { kind: "SCRAP", qty: "1", reason_code: "DAMAGED", wip_warehouse_id: wip, store_warehouse_id: scrapStore });
  assert.equal(r.status, 201);
  assert.equal(r.body.material_value, "13.00");
});

test("ASSEMBLY produces 7 units: material 91.00 (A 14 x 5 + B 7 x 3); finishing it completes the job", async () => {
  const r = await call("POST", `/job-cards/${job}/outputs`, token, { output_type: "PRODUCED", qty: "7", wip_warehouse_id: wip, fg_warehouse_id: fgStore });
  assert.equal(r.status, 201);
  assert.equal(r.body.material_value, "91.00");
  const fin = await act(opAsm, "FINISH");
  assert.equal(fin.status, 201);
  const row = (await call("GET", `/job-cards`, viewerToken)).body.find((j: { job_card_id: string }) => j.job_card_id === job);
  assert.equal(row.status, "COMPLETED");
  assert.equal(row.pending_qty, "0.000");
});

test("material totals: A consumed 20 units for 100.00 and nothing is left at the shop; B consumed 8 for 24.00", async () => {
  const mats = (await call("GET", `/job-cards/${job}/materials`, token)).body;
  const a = find(mats, "RM-A");
  const b = find(mats, "RM-B");
  assert.equal(a.consumed_qty, "20.000");
  assert.equal(a.consumed_value, "100.00");
  assert.equal(a.outstanding_qty, "0.000");
  assert.equal(b.consumed_qty, "8.000");
  assert.equal(b.consumed_value, "24.00");
  assert.equal(b.outstanding_qty, "0.000");
});

test("the operations list shows good, rejected, scrap and inspected quantities per operation", async () => {
  const ops = (await call("GET", `/job-cards/${job}/operations`, viewerToken)).body;
  assert.deepEqual(ops.map((o: Record<string, string>) => [o.code, o.good_qty, o.rejected_qty, o.scrap_qty, o.inspected_qty]),
    [["CUT", "8.000", "2.000", "0.000", "8.000"], ["ASM", "7.000", "0.000", "1.000", "0.000"]]);
});
