// Purchase-side API tests (decision D1): inspection create, post rejects, purchase returns.
// Covers the MIC-17/0671 example over HTTP: 15,000 at 26,250; 5,000 rejected; 2,000 returned.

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
let otherPlant: string;
let raw: string;
let rej: string;
let otherRaw: string;
let item: string;
let supplier: string;
let buyerId: string;
let receiptId: string;
let viewerToken: string;

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(method === "POST" || method === "PATCH" ? { "idempotency-key": randomUUID() } : {}), ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 8 });
  const tag = randomUUID().slice(0, 8);
  companyCode = `PU-${tag}`;
  company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Purchase Co','33') RETURNING company_id`, [companyCode])).rows[0].company_id;
  plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  otherPlant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P2','Plant 2','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  const uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id;
  item = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'LH-100','Lamp holder',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id;
  raw = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'RAW','RAW','Raw') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  rej = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'REJ','REJECTED','Rejected') RETURNING warehouse_id`, [company, plant])).rows[0].warehouse_id;
  otherRaw = (await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'RAW2','RAW','Raw 2') RETURNING warehouse_id`, [company, otherPlant])).rows[0].warehouse_id;
  supplier = (await db.query(`INSERT INTO supplier (company_id,code,name) VALUES ($1,'S-1','Supplier One') RETURNING supplier_id`, [company])).rows[0].supplier_id;

  const hash = await hashPassword(PASSWORD);
  const mkRole = async (code: string, perms: string[]) => {
    const r = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,$2,$2) RETURNING role_id`, [company, code])).rows[0].role_id;
    await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = ANY($2)`, [r, perms]);
    return r;
  };
  const buyerRole = await mkRole("QC_BUYER", ["INSPECTION.CREATE", "INSPECTION.POST", "PURCHASE_RETURN.CREATE", "PURCHASE_RETURN.VIEW"]);
  const viewerRole = await mkRole("VIEWER", ["PURCHASE_RETURN.VIEW"]);
  const mkUser = async (name: string) => (await db.query(
    `INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [company, name, hash])).rows[0].user_id;
  buyerId = await mkUser("buyer");
  const viewerId = await mkUser("viewer");
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [buyerId, buyerRole, plant]);
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [viewerId, viewerRole, plant]);

  // Receipt of 15,000 at 26,250 (MIC-17/0671), posted directly through the stock function.
  await db.query(`SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',15000,'MATERIAL_INWARD',$5,NULL,$6,NULL,$7,false,26250)`,
    [company, plant, raw, item, randomUUID(), randomUUID(), buyerId]);

  // The return must name the goods receipt it comes from (033). This receipt holds 10,000,000 of the item.
  const fy = (await db.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [company])).rows[0].fy_id;
  receiptId = (await db.query(`INSERT INTO goods_receipt (company_id,plant_id,fy_id,doc_number,doc_date,supplier_id,warehouse_id,total_value)
                               VALUES ($1,$2,$3,'GR/TEST/0001','2026-12-14',$4,$5,0) RETURNING goods_receipt_id`,
    [company, plant, fy, supplier, raw])).rows[0].goods_receipt_id;
  await db.query(`INSERT INTO goods_receipt_line (goods_receipt_id,line_no,item_id,qty,unit_rate,line_value) VALUES ($1,1,$2,10000000,0,0)`,
    [receiptId, item]);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  viewerToken = (await call("POST", "/auth/login", undefined, { company: companyCode, username: "viewer", password: PASSWORD })).body.token;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

async function buyerToken(): Promise<string> {
  const r = await call("POST", "/auth/login", undefined, { company: companyCode, username: "buyer", password: PASSWORD });
  assert.equal(r.status, 200);
  return r.body.token as string;
}

async function balanceOf(warehouse: string): Promise<{ qty: string; value: string }> {
  const r = await db.query(`SELECT on_hand_qty::text AS qty, value_amount::text AS value FROM stock_balance WHERE warehouse_id=$1 AND item_id=$2`, [warehouse, item]);
  return r.rows[0] ?? { qty: "0", value: "0" };
}

test("inspection: 15,000 inspected with 10,000 accepted and 5,000 rejected is created", async () => {
  const token = await buyerToken();
  const r = await call("POST", "/inspections", token, {
    plant_id: plant, item_id: item, inspection_type: "INCOMING", source_doc_id: randomUUID(),
    inspected_qty: "15000", accepted_qty: "10000", rejected_qty: "5000",
  });
  assert.equal(r.status, 201);
  assert.equal(r.body.rejected_qty, "5000.000");
});

test("inspection: accepted + rejected that does not equal inspected is refused (R7)", async () => {
  const token = await buyerToken();
  const r = await call("POST", "/inspections", token, {
    plant_id: plant, item_id: item, inspection_type: "INCOMING", source_doc_id: randomUUID(),
    inspected_qty: "100", accepted_qty: "90", rejected_qty: "5",
  });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "BUSINESS_RULE");
});

test("inspection: a quantity with more than 3 decimals is refused with 400", async () => {
  const token = await buyerToken();
  const r = await call("POST", "/inspections", token, {
    plant_id: plant, item_id: item, inspection_type: "INCOMING", source_doc_id: randomUUID(),
    inspected_qty: "1.2345", accepted_qty: "1.2345", rejected_qty: "0",
  });
  assert.equal(r.status, 400);
});

test("post-rejects: moves 5,000 at 8,750 to the rejected store; total value unchanged", async () => {
  const token = await buyerToken();
  const insp = await call("POST", "/inspections", token, {
    plant_id: plant, item_id: item, inspection_type: "INCOMING", source_doc_id: randomUUID(),
    inspected_qty: "15000", accepted_qty: "10000", rejected_qty: "5000",
  });
  const r = await call("POST", `/inspections/${insp.body.inspection_id}/post-rejects`, token,
    { raw_warehouse_id: raw, reject_warehouse_id: rej });
  assert.equal(r.status, 200);
  assert.equal(r.body.rejected_value, "8750.00");
  assert.equal(await (async () => (await balanceOf(rej)).value)(), "8750.00");
  assert.equal(await (async () => (await balanceOf(raw)).value)(), "17500.00");
  assert.equal(await (async () => (await balanceOf(rej)).qty)(), "5000.000");
});

test("post-rejects: the same inspection cannot be posted twice (409 ALREADY_POSTED)", async () => {
  const token = await buyerToken();
  const insp = await call("POST", "/inspections", token, {
    plant_id: plant, item_id: item, inspection_type: "INCOMING", source_doc_id: randomUUID(),
    inspected_qty: "10", accepted_qty: "9", rejected_qty: "1",
  });
  const path = `/inspections/${insp.body.inspection_id}/post-rejects`;
  const body = { raw_warehouse_id: raw, reject_warehouse_id: rej };
  assert.equal((await call("POST", path, token, body)).status, 200);
  const again = await call("POST", path, token, body);
  assert.equal(again.status, 409);
  assert.equal(again.body.code, "ALREADY_POSTED");
});

test("post-rejects: the rejected store must be of kind REJECTED", async () => {
  const token = await buyerToken();
  const insp = await call("POST", "/inspections", token, {
    plant_id: plant, item_id: item, inspection_type: "INCOMING", source_doc_id: randomUUID(),
    inspected_qty: "5", accepted_qty: "4", rejected_qty: "1",
  });
  const r = await call("POST", `/inspections/${insp.body.inspection_id}/post-rejects`, token,
    { raw_warehouse_id: raw, reject_warehouse_id: raw });
  assert.equal(r.status, 400);
});

test("post-rejects: a buyer cannot post using a warehouse in another plant (403 PLANT_NOT_ALLOWED)", async () => {
  const token = await buyerToken();
  const insp = await call("POST", "/inspections", token, {
    plant_id: plant, item_id: item, inspection_type: "INCOMING", source_doc_id: randomUUID(),
    inspected_qty: "5", accepted_qty: "4", rejected_qty: "1",
  });
  const r = await call("POST", `/inspections/${insp.body.inspection_id}/post-rejects`, token,
    { raw_warehouse_id: otherRaw, reject_warehouse_id: rej });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "PLANT_NOT_ALLOWED");
});

test("purchase return: 2,000 returned reverses 3,500 (1.75 each); the response shows the value removed", async () => {
  const token = await buyerToken();
  const r = await call("POST", "/purchase-returns", token,
    { supplier_id: supplier, goods_receipt_id: receiptId, warehouse_id: rej, item_id: item, qty: "2000" }, { "idempotency-key": randomUUID() });
  assert.equal(r.status, 201);
  assert.equal(r.body.value_amount, "3500.00");
  assert.equal(r.body.unit_cost, "1.7500");
});

test("purchase return: returning more than is in the rejected store is refused (R2_STOCK_SHORT)", async () => {
  const token = await buyerToken();
  const r = await call("POST", "/purchase-returns", token,
    { supplier_id: supplier, goods_receipt_id: receiptId, warehouse_id: rej, item_id: item, qty: "999999" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "R2_STOCK_SHORT");
});

test("purchase return: a repeated request with the same key returns the same answer, one return only", async () => {
  const token = await buyerToken();
  const key = randomUUID();
  const body = { supplier_id: supplier, goods_receipt_id: receiptId, warehouse_id: rej, item_id: item, qty: "100" };
  const first = await call("POST", "/purchase-returns", token, body, { "idempotency-key": key });
  const second = await call("POST", "/purchase-returns", token, body, { "idempotency-key": key });
  assert.equal(first.status, 201);
  assert.deepEqual(second.body, first.body);
  const count = await db.query(`SELECT count(*)::int AS n FROM purchase_return WHERE supplier_id=$1 AND qty=100`, [supplier]);
  assert.equal(count.rows[0].n, 1);
});

test("purchase return: a user without PURCHASE_RETURN.CREATE is refused (403) and nothing is written", async () => {
  const before = await db.query(`SELECT count(*)::int AS n FROM purchase_return WHERE company_id=$1`, [company]);
  const r = await call("POST", "/purchase-returns", viewerToken,
    { supplier_id: supplier, warehouse_id: rej, item_id: item, qty: "1" });
  assert.equal(r.status, 403);
  const after = await db.query(`SELECT count(*)::int AS n FROM purchase_return WHERE company_id=$1`, [company]);
  assert.equal(after.rows[0].n, before.rows[0].n);
});

test("purchase return: a viewer can list returns with the value of each", async () => {
  const r = await call("GET", "/purchase-returns", viewerToken);
  assert.equal(r.status, 200);
  assert.ok(r.body.length >= 1);
  assert.ok(r.body.every((row: { value_amount: string }) => /^\d+\.\d{2}$/.test(row.value_amount)));
});

test("inspection: a source document is optional; the server marks the record MANUAL until receipts exist", async () => {
  const token = await buyerToken();
  const r = await call("POST", "/inspections", token, {
    plant_id: plant, item_id: item, inspection_type: "INCOMING",
    inspected_qty: "4", accepted_qty: "4", rejected_qty: "0",
  });
  assert.equal(r.status, 201);
  const row = await db.query(`SELECT source_doc_type FROM inspection WHERE inspection_id=$1`, [r.body.inspection_id]);
  assert.equal(row.rows[0].source_doc_type, "MANUAL");
});
