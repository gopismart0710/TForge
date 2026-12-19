// Routing, part 2c: PLATING is a sub-contract operation (material B goes to the vendor), then ASSEMBLY (in-house, material A).
// Mock data: finished item FG-S, job quantity 10.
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
let vendorStore: string;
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
  companyCode = `SC-${tag}`;
  company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Subcontract Co','33') RETURNING company_id`, [companyCode])).rows[0].company_id;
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
  vendorStore = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'VEN','VENDOR','Vendor') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  opCut = (await db.query(`INSERT INTO operation (company_id,code,name,is_subcontract) VALUES ($1,'PLT','Plating',true) RETURNING operation_id`, [company])).rows[0].operation_id;
  opAsm = (await db.query(`INSERT INTO operation (company_id,code,name) VALUES ($1,'ASM','Assembly') RETURNING operation_id`, [company])).rows[0].operation_id;

  const bomId = (await db.query(`INSERT INTO bom_header (company_id,parent_item_id) VALUES ($1,$2) RETURNING bom_id`, [company, fgItem])).rows[0].bom_id;
  const ver = (await db.query(`INSERT INTO bom_version (bom_id,revision,status) VALUES ($1,1,'DRAFT') RETURNING bom_version_id`, [bomId])).rows[0].bom_version_id;
  // BOM lines: A at CUT (line 1), B at ASSEMBLY (line 2). Quantities per one unit of FG-R.
  // Point 6: the job-order decision is on the BOM line (PLATING is sent out in this BOM).
  await db.query(`INSERT INTO bom_component (bom_version_id,line_no,component_item_id,qty_per_unit,uom_id,operation_id,is_subcontract) VALUES ($1,1,$2,1,$3,$4,true)`, [ver, compB, uom, opCut]);
  await db.query(`INSERT INTO bom_component (bom_version_id,line_no,component_item_id,qty_per_unit,uom_id,operation_id) VALUES ($1,2,$2,2,$3,$4)`, [ver, compA, uom, opAsm]);

  const po = (await db.query(`INSERT INTO production_order (company_id,plant_id,fy_id,doc_number,doc_date,item_id,bom_version_id,planned_qty,status)
     VALUES ($1,$2,$3,'PO/S1','2026-12-11',$4,$5,10,'APPROVED') RETURNING production_order_id`, [company, plant, fy, fgItem, ver])).rows[0].production_order_id;
  job = (await db.query(`INSERT INTO job_card (company_id,plant_id,fy_id,doc_number,production_order_id,bom_version_id,qty,pending_qty,status)
     VALUES ($1,$2,$3,'JC/S1',$4,$5,10,10,'DRAFT') RETURNING job_card_id`, [company, plant, fy, po, ver])).rows[0].job_card_id;
  // Materials copied from the BOM for 10 units: A 20 (2 per unit), B 10 (1 per unit).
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

const vIssue = (opId: string, item: string, qty: string) =>
  call("POST", `/job-cards/${job}/operations/${opId}/vendor-issues`, token, { item_id: item, qty, raw_warehouse_id: raw, vendor_warehouse_id: vendorStore });
const vReturn = (item: string, qty: string) =>
  call("POST", `/job-cards/${job}/vendor-returns`, token, { item_id: item, qty, vendor_warehouse_id: vendorStore, raw_warehouse_id: raw });
const vReceipt = (opId: string, qty: string) =>
  call("POST", `/job-cards/${job}/operations/${opId}/vendor-receipts`, token, { qty, vendor_warehouse_id: vendorStore });
const mat = async (code: string) => (await call("GET", `/job-cards/${job}/materials`, token)).body.find((r: { code: string }) => r.code === code);

test("release: PLATING then ASSEMBLY; start PLATING", async () => {
  assert.equal((await call("POST", `/job-cards/${job}/release`, token, {})).status, 200);
  const r = await act(opCut, "START");
  assert.equal(r.status, 201);
  assert.equal(r.body.job_status, "IN_PROGRESS");
});

test("the sub-contract material cannot be issued in-house (SUBCONTRACT_MATERIAL)", async () => {
  const r = await call("POST", `/job-cards/${job}/issues`, token, { raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: compB, qty: "5" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "SUBCONTRACT_MATERIAL");
});

test("a vendor issue on an in-house operation is refused (NOT_SUBCONTRACT); a vendor receipt there too", async () => {
  const issue = await vIssue(opAsm, compA, "1");
  assert.equal(issue.status, 400);
  assert.equal(issue.body.code, "NOT_SUBCONTRACT");
  const receipt = await vReceipt(opAsm, "1");
  assert.equal(receipt.status, 400);
  assert.equal(receipt.body.code, "NOT_SUBCONTRACT");
});

test("vendor issue: 12 units of B to the vendor (36.00); it stays on the job's books, at the vendor", async () => {
  const r = await vIssue(opCut, compB, "12");
  assert.equal(r.status, 201);
  assert.equal(r.body.issued_value, "36.00");
  const b = await mat("RM-B");
  assert.equal(b.at_vendor_qty, "12.000");
  assert.equal(b.at_vendor_value, "36.00");
});

test("vendor return of 13 is more than the 12 at the vendor (VENDOR_SHORT)", async () => {
  const r = await vReturn(compB, "13");
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "VENDOR_SHORT");
});

test("goods back from the vendor: 4 units (B used 4 x 1 = 4 at 3.00 = 12.00); the rest stays at the vendor", async () => {
  const r = await vReceipt(opCut, "4");
  assert.equal(r.status, 201);
  assert.equal(r.body.material_value, "12.00");
  assert.equal(r.body.good_qty, "4.000");
  assert.equal((await mat("RM-B")).at_vendor_qty, "8.000");
});

test("output on a sub-contract operation is refused (SUBCONTRACT_OUTPUT); its good comes from the receipt", async () => {
  const r = await call("POST", `/job-cards/${job}/operations/${opCut}/outputs`, token, { qty: "1" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "SUBCONTRACT_OUTPUT");
});

test("the remaining 6 units come back (18.00); 2 units of material are still at the vendor", async () => {
  const r = await vReceipt(opCut, "6");
  assert.equal(r.status, 201);
  assert.equal(r.body.material_value, "18.00");
  assert.equal(r.body.good_qty, "10.000");
  const b = await mat("RM-B");
  assert.equal(b.at_vendor_qty, "2.000");
  assert.equal(b.at_vendor_value, "6.00");
});

test("PLATING cannot finish while material is still at the vendor (MATERIAL_AT_VENDOR)", async () => {
  const r = await act(opCut, "FINISH");
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "MATERIAL_AT_VENDOR");
});

test("the unused 2 units go back from the vendor (6.00); PLATING finishes", async () => {
  const back = await vReturn(compB, "2");
  assert.equal(back.status, 201);
  assert.equal(back.body.returned_value, "6.00");
  assert.equal((await mat("RM-B")).at_vendor_qty, "0.000");
  const fin = await act(opCut, "FINISH");
  assert.equal(fin.status, 201);
  assert.equal(fin.body.operation_status, "DONE");
});

test("ASSEMBLY: issue A for 20 (100.00); produce 10: only A is charged at this step (100.00); the job completes", async () => {
  assert.equal((await act(opAsm, "START")).status, 201);
  const iss = await call("POST", `/job-cards/${job}/issues`, token, { raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: compA, qty: "20" });
  assert.equal(iss.status, 201);
  const out = await call("POST", `/job-cards/${job}/outputs`, token, { output_type: "PRODUCED", qty: "10", wip_warehouse_id: wip, fg_warehouse_id: fgStore });
  assert.equal(out.status, 201);
  assert.equal(out.body.material_value, "100.00");
  assert.equal((await act(opAsm, "FINISH")).status, 201);
  const row = (await call("GET", `/job-cards`, viewerToken)).body.find((j: { job_card_id: string }) => j.job_card_id === job);
  assert.equal(row.status, "COMPLETED");
});

test("material totals: B issued 36.00, returned 6.00, consumed 30.00 and nothing left; A consumed 100.00", async () => {
  const b = await mat("RM-B");
  assert.equal(b.issued_value, "36.00");
  assert.equal(b.returned_value, "6.00");
  assert.equal(b.consumed_value, "30.00");
  assert.equal(b.outstanding_qty, "0.000");
  assert.equal(b.at_vendor_qty, "0.000");
  const a = await mat("RM-A");
  assert.equal(a.consumed_value, "100.00");
  assert.equal(a.outstanding_qty, "0.000");
});

test("a viewer cannot issue to the vendor (403)", async () => {
  const r = await call("POST", `/job-cards/${job}/operations/${opCut}/vendor-issues`, viewerToken,
    { item_id: compB, qty: "1", raw_warehouse_id: raw, vendor_warehouse_id: vendorStore });
  assert.equal(r.status, 403);
});

test("job-order material lists only sub-contract processes, with the amount still at the vendor", async () => {
  const r = await call("GET", `/job-cards/${job}/job-order-materials`, token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  for (const x of r.body) {
    assert.equal(x.operation_code, "PLT", "only the sub-contract process is listed");
    assert.equal(typeof x.at_vendor_qty, "string");
  }
});

test("point 6: the job copies each process's job-order choice from its BOM at release", async () => {
  const flags = (await db.query(`SELECT operation_id, is_subcontract FROM job_card_operation WHERE job_card_id = $1`, [job])).rows;
  const plt = flags.find((f) => f.operation_id === opCut);
  const asm = flags.find((f) => f.operation_id === opAsm);
  assert.ok(plt && asm, "both processes are on the job");
  assert.equal(plt.is_subcontract, true, "PLATING is a job order on this BOM");
  assert.equal(asm.is_subcontract, false, "ASSEMBLY is in-house on this BOM");
});
