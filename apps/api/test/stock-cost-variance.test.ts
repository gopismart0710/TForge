// Stage 5 part 3: the cost variance report. Read-only, needs STOCK_ADJ.VIEW.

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
let viewerToken: string;
let noAccessToken: string;

async function get(path: string, t: string) {
  const res = await fetch(base + path, { headers: { authorization: `Bearer ${t}` } });
  return { status: res.status, body: await res.json() };
}

async function login(username: string) {
  const res = await fetch(base + "/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ company: companyCode, username, password: PASSWORD }),
  });
  return (await res.json()).token as string;
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  const tag = randomUUID().slice(0, 8);
  companyCode = `CV-${tag}`;
  const company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Variance Co','33') RETURNING company_id`, [companyCode])).rows[0].company_id;
  const plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  const uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id;
  const item = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'RM-9','Brass',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  const warehouse = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'RAW','RAW','Raw') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;

  const hash = await hashPassword(PASSWORD);
  const viewerRole = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'VIEWER','Viewer') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code='STOCK_ADJ.VIEW'`, [viewerRole]);
  const viewer = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'viewer','Viewer',$2) RETURNING user_id`, [company, hash])).rows[0].user_id;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [viewer, viewerRole, plant]);
  await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'nobody','Nobody',$2)`, [company, hash]);

  // Stock 10 at 20, issue 14 against an approved exception (short 4 at 20), then receive 10 at 25: variance 20.
  const requester = (await db.query(`SELECT user_id FROM app_user WHERE company_id=$1 AND username='viewer'`, [company])).rows[0].user_id;
  await db.query(`SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',10,'RECEIPT',gen_random_uuid(),NULL,gen_random_uuid(),20,$5,false,NULL)`,
    [company, plant, warehouse, item, requester]);
  const job = randomUUID();
  const exc = (await db.query(
    `INSERT INTO stock_negative_exception (company_id,plant_id,warehouse_id,item_id,qty,source_doc_type,source_doc_id,reason,requested_by)
     VALUES ($1,$2,$3,$4,4,'JOB_CARD_ISSUE',$5,'Issued before the receipt was booked',$6) RETURNING exception_id`,
    [company, plant, warehouse, item, job, requester])).rows[0].exception_id;
  const approver = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'approver','Approver',$2) RETURNING user_id`, [company, hash])).rows[0].user_id;
  await db.query(`SELECT decide_negative_exception($1, $2, false)`, [exc, approver]);
  await db.query(`SELECT post_stock_movement($1,$2,$3,$4,'TRANSFER_OUT',14,'JOB_CARD_ISSUE',$5,NULL,gen_random_uuid(),NULL,$6,false,NULL)`,
    [company, plant, warehouse, item, job, requester]);
  await db.query(`SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',10,'RECEIPT',gen_random_uuid(),NULL,gen_random_uuid(),25,$5,false,NULL)`,
    [company, plant, warehouse, item, requester]);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  viewerToken = await login("viewer");
  noAccessToken = await login("nobody");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("the variance report lists the settled receipt with its cover, purchase value and variance", async () => {
  const r = await get("/stock-cost-variances", viewerToken);
  assert.equal(r.status, 200);
  const row = r.body.rows.find((x: { item_code: string }) => x.item_code === "RM-9");
  assert.ok(row);
  assert.equal(row.settled_qty, "4.000");
  assert.equal(row.cover_value, "80.00");
  assert.equal(row.purchase_value, "100.00");
  assert.equal(row.variance_amount, "20.00");
  assert.equal(row.receipt_movement, "RECEIPT_RM");
  assert.equal(r.body.total_variance, "20.00");
});

test("a user without the stock view right cannot see the report", async () => {
  const r = await get("/stock-cost-variances", noAccessToken);
  assert.equal(r.status, 403);
});
