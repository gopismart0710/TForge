// Routing, part 2a: a two-operation job (CUT then ASSEMBLY) runs operation by operation over HTTP.
// Mock data: finished item FG-R, components A (used at CUT) and B (used at ASSEMBLY). Job quantity 10.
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
  companyCode = `RO-${tag}`;
  company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Routing API Co','33') RETURNING company_id`, [companyCode])).rows[0].company_id;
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
  opCut = (await db.query(`INSERT INTO operation (company_id,code,name) VALUES ($1,'CUT','Cutting') RETURNING operation_id`, [company])).rows[0].operation_id;
  opAsm = (await db.query(`INSERT INTO operation (company_id,code,name) VALUES ($1,'ASM','Assembly') RETURNING operation_id`, [company])).rows[0].operation_id;

  const bomId = (await db.query(`INSERT INTO bom_header (company_id,parent_item_id) VALUES ($1,$2) RETURNING bom_id`, [company, fgItem])).rows[0].bom_id;
  const ver = (await db.query(`INSERT INTO bom_version (bom_id,revision,status) VALUES ($1,1,'DRAFT') RETURNING bom_version_id`, [bomId])).rows[0].bom_version_id;
  // BOM lines: A at CUT (line 1), B at ASSEMBLY (line 2). Quantities per one unit of FG-R.
  await db.query(`INSERT INTO bom_component (bom_version_id,line_no,component_item_id,qty_per_unit,uom_id,operation_id) VALUES ($1,1,$2,2,$3,$4)`, [ver, compA, uom, opCut]);
  await db.query(`INSERT INTO bom_component (bom_version_id,line_no,component_item_id,qty_per_unit,uom_id,operation_id) VALUES ($1,2,$2,1,$3,$4)`, [ver, compB, uom, opAsm]);

  const po = (await db.query(`INSERT INTO production_order (company_id,plant_id,fy_id,doc_number,doc_date,item_id,bom_version_id,planned_qty,status)
     VALUES ($1,$2,$3,'PO/R1','2026-12-11',$4,$5,10,'APPROVED') RETURNING production_order_id`, [company, plant, fy, fgItem, ver])).rows[0].production_order_id;
  job = (await db.query(`INSERT INTO job_card (company_id,plant_id,fy_id,doc_number,production_order_id,bom_version_id,qty,pending_qty,status)
     VALUES ($1,$2,$3,'JC/R1',$4,$5,10,10,'DRAFT') RETURNING job_card_id`, [company, plant, fy, po, ver])).rows[0].job_card_id;
  // Materials copied from the BOM for 10 units: A 20, B 10.
  await db.query(`INSERT INTO job_card_material (job_card_id,component_item_id,uom_id,qty_per_unit,required_qty) VALUES ($1,$2,$3,2,20)`, [job, compA, uom]);
  await db.query(`INSERT INTO job_card_material (job_card_id,component_item_id,uom_id,qty_per_unit,required_qty) VALUES ($1,$2,$3,1,10)`, [job, compB, uom]);

  const hash = await hashPassword(PASSWORD);
  const shopRole = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'SHOP','Shop') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('PRODUCTION.VIEW','PRODUCTION.ENTRY','PRODUCTION.ISSUE','STORE.ISSUE','PRODUCTION.RETURN','PRODUCTION.PRODUCE','ITEM.VIEW')`, [shopRole]);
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

test("release sequences the operations from the BOM: CUT first, then ASSEMBLY; the job is RELEASED", async () => {
  const rel = await call("POST", `/job-cards/${job}/release`, token, {});
  assert.equal(rel.status, 200);
  const ops = await call("GET", `/job-cards/${job}/operations`, viewerToken);
  assert.equal(ops.status, 200);
  assert.deepEqual(ops.body.map((o: { code: string; seq_no: number; status: string }) => [o.code, o.seq_no, o.status]),
    [["CUT", 1, "NOT_STARTED"], ["ASM", 2, "NOT_STARTED"]]);
  const mats = await call("GET", `/job-cards/${job}/materials`, viewerToken);
  assert.equal(mats.body.length, 2);
});

test("material cannot be issued before the job starts (JOB_NOT_IN_PROGRESS)", async () => {
  const r = await call("POST", `/job-cards/${job}/issues`, token, { raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: compA, qty: "20" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "JOB_NOT_IN_PROGRESS");
});

test("the job-level start is refused on a routed job (ROUTED_JOB)", async () => {
  const r = await call("POST", `/job-cards/${job}/entries`, token, { entry_type: "START" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "ROUTED_JOB");
});

test("ASSEMBLY cannot start before CUT is done (PREVIOUS_OPERATION_NOT_DONE)", async () => {
  const r = await act(opAsm, "START");
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "PREVIOUS_OPERATION_NOT_DONE");
});

test("CUT starts; the job moves to IN_PROGRESS", async () => {
  const r = await act(opCut, "START");
  assert.equal(r.status, 201);
  assert.equal(r.body.job_status, "IN_PROGRESS");
  assert.equal(r.body.operation_status, "RUNNING");
});

test("material for ASSEMBLY cannot be issued while CUT runs (OPERATION_NOT_RUNNING)", async () => {
  const r = await call("POST", `/job-cards/${job}/issues`, token, { raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: compB, qty: "10" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "OPERATION_NOT_RUNNING");
});

test("A for CUT is issued while CUT runs: 20 units", async () => {
  const r = await call("POST", `/job-cards/${job}/issues`, token, { raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: compA, qty: "20" });
  assert.equal(r.status, 201);
  assert.equal(r.body.issued_value, "100.00");
});

test("pause CUT: issue is refused while paused; resume; ASSEMBLY cannot start while CUT is paused or running", async () => {
  assert.equal((await act(opCut, "PAUSE")).status, 201);
  const paused = await call("POST", `/job-cards/${job}/issues`, token, { raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: compA, qty: "1" });
  assert.equal(paused.status, 400);
  assert.equal(paused.body.code, "PROCESS_NOT_RUNNING");
  const asmWhilePaused = await act(opAsm, "START");
  assert.equal(asmWhilePaused.status, 400);
  assert.equal(asmWhilePaused.body.code, "PREVIOUS_OPERATION_NOT_DONE");
  const resumed = await act(opCut, "RESUME");
  assert.equal(resumed.status, 201);
  assert.equal(resumed.body.operation_status, "RUNNING");
});

test("CUT output: 6 good units; going past the job quantity is refused (OVER_JOB_QTY)", async () => {
  const ok = await call("POST", `/job-cards/${job}/operations/${opCut}/outputs`, token, { qty: "6" });
  assert.equal(ok.status, 201);
  assert.equal(ok.body.good_qty, "6.000");
  const over = await call("POST", `/job-cards/${job}/operations/${opCut}/outputs`, token, { qty: "5" });
  assert.equal(over.status, 400);
  assert.equal(over.body.code, "OVER_JOB_QTY");
});

test("CUT cannot be finished with only 6 of 10 units through it (OPERATION_INCOMPLETE)", async () => {
  const r = await act(opCut, "FINISH");
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "OPERATION_INCOMPLETE");
});

test("CUT output of the remaining 4 units; CUT finishes; output on a done operation is refused", async () => {
  assert.equal((await call("POST", `/job-cards/${job}/operations/${opCut}/outputs`, token, { qty: "4" })).status, 201);
  const fin = await act(opCut, "FINISH");
  assert.equal(fin.status, 201);
  assert.equal(fin.body.operation_status, "DONE");
  const late = await call("POST", `/job-cards/${job}/operations/${opCut}/outputs`, token, { qty: "1" });
  assert.equal(late.status, 400);
  assert.equal(late.body.code, "OPERATION_NOT_RUNNING");
});

test("ASSEMBLY starts; A (CUT's material) cannot be issued now; B is issued: 10 units", async () => {
  const start = await act(opAsm, "START");
  assert.equal(start.status, 201);
  const wrong = await call("POST", `/job-cards/${job}/issues`, token, { raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: compA, qty: "1" });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.code, "OPERATION_NOT_RUNNING");
  const b = await call("POST", `/job-cards/${job}/issues`, token, { raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: compB, qty: "10" });
  assert.equal(b.status, 201);
  assert.equal(b.body.issued_value, "30.00");
});

test("finished goods: the last operation posts 10 units; the consumed value is 100 + 30 = 130.00", async () => {
  const r = await call("POST", `/job-cards/${job}/outputs`, token, { output_type: "PRODUCED", qty: "10", wip_warehouse_id: wip, fg_warehouse_id: fgStore });
  assert.equal(r.status, 201);
  assert.equal(r.body.material_value, "130.00");
  const ops = await call("GET", `/job-cards/${job}/operations`, viewerToken);
  assert.deepEqual(ops.body.map((o: { good_qty: string }) => o.good_qty), ["10.000", "10.000"]);
});

test("ASSEMBLY finishes once all units are produced; the job is COMPLETED", async () => {
  const fin = await act(opAsm, "FINISH");
  assert.equal(fin.status, 201);
  const job2 = await call("GET", `/job-cards`, viewerToken);
  const row = job2.body.find((j: { job_card_id: string }) => j.job_card_id === job);
  assert.equal(row.status, "COMPLETED");
  assert.equal(row.pending_qty, "0.000");
});

test("a finished job cannot be posted to again (operations are done; output refused)", async () => {
  const r = await call("POST", `/job-cards/${job}/outputs`, token, { output_type: "PRODUCED", qty: "1", wip_warehouse_id: wip, fg_warehouse_id: fgStore });
  assert.equal(r.status, 400);
});

test("a viewer cannot start an operation (403)", async () => {
  const r = await call("POST", `/job-cards/${job}/operations/${opAsm}/actions`, viewerToken, { action: "START" });
  assert.equal(r.status, 403);
});

test("an unknown action is refused with 400 VALIDATION", async () => {
  const r = await call("POST", `/job-cards/${job}/operations/${opAsm}/actions`, token, { action: "SKIP" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "VALIDATION");
});

test("the job's time per process is listed in sequence, with a job total", async () => {
  const r = await call("GET", `/job-cards/${job}/operation-times`, viewerToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.operations.map((o: { operation_code: string }) => o.operation_code), ["CUT", "ASM"]);
  assert.match(r.body.job_active_minutes, /^\d+\.\d$/);
});

test("the job's material against the BOM is listed by process, with a limit of 5 percent", async () => {
  const r = await call("GET", `/job-cards/${job}/material-variance`, viewerToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.limit_pct, 5);
  assert.ok(r.body.rows.length >= 1);
  for (const row of r.body.rows) assert.equal(typeof row.flagged, "boolean");
});

test("the job's material usage and loss is listed; a gap is flagged only on a completed job", async () => {
  const r = await call("GET", `/job-cards/${job}/material-loss`, viewerToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.completed, r.body.job_status === "COMPLETED");
  assert.ok(r.body.rows.length >= 1);
  for (const row of r.body.rows) {
    const gap = Number(row.loss_qty) > 0;
    assert.equal(row.flagged, r.body.completed && gap);
    assert.equal(row.loss_value, undefined, "the value is hidden without the job cost right");
    assert.match(row.loss_qty, /^-?\d+(\.\d+)?$/);
  }
});

test("the reject log lists each reject or scrap with its process, quantity and reason", async () => {
  const r = await call("GET", `/job-cards/${job}/reject-log`, viewerToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(Array.isArray(r.body));
  for (const row of r.body) {
    assert.ok(["REJECTED", "SCRAP"].includes(row.entry_type));
    assert.ok(row.reason && row.reason.length >= 2, "every reject has a reason");
  }
});

test("job-order material is listed by process only for sub-contract processes (none on this in-house job)", async () => {
  const r = await call("GET", `/job-cards/${job}/job-order-materials`, viewerToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, []);
});

test("the material loss report lists each job; a loss is flagged only when the job is completed", async () => {
  const r = await call("GET", `/reports/material-loss`, viewerToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const mine = r.body.find((x: { job_card_id: string }) => x.job_card_id === job);
  assert.ok(mine, "this job is listed");
  assert.equal(mine.flagged, mine.status === "COMPLETED" && Number(mine.loss_qty) > 0);
  assert.equal(mine.loss_value, undefined, "value hidden without the job cost right");
});
