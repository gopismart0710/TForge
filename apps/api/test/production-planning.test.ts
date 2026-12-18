// Production planning: production order from an approved BOM; job cards cut from it with materials copied
// (required = qty per unit x qty x (1 + scrap %)). Mock data: FG-P (planned 100), A (2 per unit, 10% scrap), B (1 per unit).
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
let fgItem: string;
let compA: string;
let compB: string;
let uom: string;
let approvedVersion: string;
let draftVersion: string;
let token: string;
let viewerToken: string;
let order: string;

async function call(method: string, path: string, t?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}), ...(method === "POST" || method === "PATCH" ? { "idempotency-key": randomUUID() } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}


// Production orders are created SUBMITTED and need an approver; these planning tests check planning, so approve in the database.
async function createOrder(token: string, body: unknown) {
  const r = await call("POST", "/production-orders", token, body);
  if (r.status === 201) await db.query(`UPDATE production_order SET status = 'APPROVED' WHERE production_order_id = $1`, [r.body.production_order_id]);
  return r;
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 8 });
  companyCode = `PP-${randomUUID().slice(0, 8)}`;
  company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Planning Co','33') RETURNING company_id`, [companyCode])).rows[0].company_id;
  plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  await db.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31')`, [company]);
  uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id;
  fgItem = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'FG-P','Planned product',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  compA = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-PA','Component A',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  compB = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-PB','Component B',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;

  const bomId = (await db.query(`INSERT INTO bom_header (company_id,parent_item_id) VALUES ($1,$2) RETURNING bom_id`, [company, fgItem])).rows[0].bom_id;
  approvedVersion = (await db.query(`INSERT INTO bom_version (bom_id,revision,status) VALUES ($1,1,'DRAFT') RETURNING bom_version_id`, [bomId])).rows[0].bom_version_id;
  await db.query(`INSERT INTO bom_component (bom_version_id,line_no,component_item_id,qty_per_unit,uom_id,scrap_pct) VALUES ($1,1,$2,2,$3,10)`, [approvedVersion, compA, uom]);
  await db.query(`INSERT INTO bom_component (bom_version_id,line_no,component_item_id,qty_per_unit,uom_id,scrap_pct) VALUES ($1,2,$2,1,$3,0)`, [approvedVersion, compB, uom]);
  await db.query(`UPDATE bom_version SET status='APPROVED', approved_at=now() WHERE bom_version_id=$1`, [approvedVersion]);
  draftVersion = (await db.query(`INSERT INTO bom_version (bom_id,revision,status) VALUES ($1,2,'DRAFT') RETURNING bom_version_id`, [bomId])).rows[0].bom_version_id;

  const hash = await hashPassword(PASSWORD);
  const planner = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'PLANNER','Planner') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('PRODUCTION.PLAN','PRODUCTION.VIEW','PRODUCTION.ENTRY')`, [planner]);
  const viewer = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'VIEWER','Viewer') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = 'PRODUCTION.VIEW'`, [viewer]);
  const u1 = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'planner','Planner',$2) RETURNING user_id`, [company, hash])).rows[0].user_id;
  const u2 = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'viewer','Viewer',$2) RETURNING user_id`, [company, hash])).rows[0].user_id;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [u1, planner, plant]);
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [u2, viewer, plant]);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  token = (await call("POST", "/auth/login", undefined, { company: companyCode, username: "planner", password: PASSWORD })).body.token;
  viewerToken = (await call("POST", "/auth/login", undefined, { company: companyCode, username: "viewer", password: PASSWORD })).body.token;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("a production order cannot come from a draft BOM version (BUSINESS_RULE)", async () => {
  const r = await createOrder(token, { bom_version_id: draftVersion, plant_id: plant, doc_date: "2026-12-15", qty: "100" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "BUSINESS_RULE");
});

test("a production order for 100 units from the approved BOM", async () => {
  const r = await createOrder(token, { bom_version_id: approvedVersion, plant_id: plant, doc_date: "2026-12-15", qty: "100" });
  assert.equal(r.status, 201);
  assert.equal(r.body.status, "SUBMITTED");
  order = r.body.production_order_id;
  const list = (await call("GET", "/production-orders", viewerToken)).body.find((o: { production_order_id: string }) => o.production_order_id === order);
  assert.equal(list.item_code, "FG-P");
  assert.equal(list.planned_qty, "100.000");
  assert.equal(list.unplanned_qty, "100.000");
});

test("a job card for 60 units copies the BOM: A needs 2 x 60 x 1.10 = 132.000 (10% scrap), B needs 60.000", async () => {
  const r = await call("POST", "/job-cards", token, { production_order_id: order, qty: "60" });
  assert.equal(r.status, 201);
  assert.equal(r.body.status, "DRAFT");
  assert.equal(r.body.material_lines, 2);
  const mats = (await call("GET", `/job-cards/${r.body.job_card_id}/materials`, viewerToken)).body;
  const a = mats.find((m: { code: string }) => m.code === "RM-PA");
  const b = mats.find((m: { code: string }) => m.code === "RM-PB");
  assert.equal(a.required_qty, "132.000");
  assert.equal(b.required_qty, "60.000");
});

test("cutting 50 more is refused: only 40 units are left to cut (OVER_PLANNED)", async () => {
  const r = await call("POST", "/job-cards", token, { production_order_id: order, qty: "50" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "OVER_PLANNED");
});

test("cutting the last 40 uses up the order; the job card can be released", async () => {
  const r = await call("POST", "/job-cards", token, { production_order_id: order, qty: "40" });
  assert.equal(r.status, 201);
  const list = (await call("GET", "/production-orders", viewerToken)).body.find((o: { production_order_id: string }) => o.production_order_id === order);
  assert.equal(list.unplanned_qty, "0.000");
  const rel = await call("POST", `/job-cards/${r.body.job_card_id}/release`, token, {});
  assert.equal(rel.status, 200);
});

test("a viewer cannot create a production order (403)", async () => {
  const r = await createOrder(viewerToken, { bom_version_id: approvedVersion, plant_id: plant, doc_date: "2026-12-15", qty: "5" });
  assert.equal(r.status, 403);
});
