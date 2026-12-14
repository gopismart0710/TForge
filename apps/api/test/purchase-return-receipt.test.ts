// A purchase return names the goods receipt it comes from, and cannot exceed what that receipt holds (real PostgreSQL, real HTTP).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "return-receipt-password-123";

let db: pg.Pool;
let server: Server;
let base: string;
let companyId: string;
let plantId: string;
let fyId: string;
let supplierId: string;
let otherSupplierId: string;
let rawId: string;
let rejectId: string;
let itemId: string;
let otherItemId: string;
let userId: string;
let token: string;

async function call(method: string, path: string, tok?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (tok) headers.authorization = `Bearer ${tok}`;
  if (method === "POST" && !path.startsWith("/auth/")) headers["idempotency-key"] = randomUUID();
  const res = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function receive(supplier: string, item: string, qty: string, rate: string): Promise<string> {
  const r = await call("POST", "/goods-receipts", token, {
    supplier_id: supplier, warehouse_id: rawId, fy_id: fyId, doc_date: "2026-12-14",
    documents: [], rate_alert_acknowledged: true, lines: [{ item_id: item, qty, unit_rate: rate }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.goods_receipt_id as string;
}

// Rejected goods are moved into the rejected store by inspection; the test puts 10 there directly.
async function stockRejected(item: string, qty: string) {
  await db.query(
    `SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',$5,'TEST',$6,NULL,gen_random_uuid(),5,$7,false,NULL)`,
    [companyId, plantId, rejectId, item, qty, randomUUID(), userId],
  );
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 5 });
  const company = `PRR-${randomUUID().slice(0, 8)}`;
  companyId = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Return Receipt Co','33') RETURNING company_id`, [company])).rows[0].company_id as string;
  plantId = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
  fyId = (await db.query(`INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [companyId])).rows[0].fy_id as string;
  supplierId = (await db.query(`INSERT INTO supplier (company_id, code, name, state_code) VALUES ($1,'V0001','Steel','33') RETURNING supplier_id`, [companyId])).rows[0].supplier_id as string;
  otherSupplierId = (await db.query(`INSERT INTO supplier (company_id, code, name, state_code) VALUES ($1,'V0002','Wire','33') RETURNING supplier_id`, [companyId])).rows[0].supplier_id as string;
  rawId = (await db.query(`INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1,$2,'RM1','RAW','Raw') RETURNING warehouse_id`, [companyId, plantId])).rows[0].warehouse_id as string;
  rejectId = (await db.query(`INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1,$2,'REJ1','REJECTED','Rejected') RETURNING warehouse_id`, [companyId, plantId])).rows[0].warehouse_id as string;
  const cat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  const uom = (await db.query(`INSERT INTO uom (company_id, code) VALUES ($1,'KG') RETURNING uom_id`, [companyId])).rows[0].uom_id as string;
  itemId = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,'RM-X','Coil',$2,$3) RETURNING item_id`, [companyId, cat, uom])).rows[0].item_id as string;
  otherItemId = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,'RM-Y','Wire',$2,$3) RETURNING item_id`, [companyId, cat, uom])).rows[0].item_id as string;

  const role = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,'STORES','STORES') RETURNING role_id`, [companyId])).rows[0].role_id as string;
  for (const p of ["GOODS_RECEIPT.CREATE", "GOODS_RECEIPT.VIEW", "GOODS_RECEIPT.REVERSE", "PURCHASE_RETURN.VIEW", "PURCHASE_RETURN.CREATE", "SUPPLIER.VIEW"]) {
    await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = $2`, [role, p]);
  }
  userId = (await db.query(`INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,'stores','Stores',$2) RETURNING user_id`, [companyId, await hashPassword(PASSWORD)])).rows[0].user_id as string;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [userId, role, plantId]);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  token = (await call("POST", "/auth/login", undefined, { company, username: "stores", password: PASSWORD })).body.token as string;
});

after(async () => {
  server?.close();
  await db?.end();
});

test("a return must name a receipt, and takes no more than that receipt holds", async () => {
  const grn = await receive(supplierId, itemId, "10", "5");
  await stockRejected(itemId, "10");

  const missing = await call("POST", "/purchase-returns", token, { supplier_id: supplierId, warehouse_id: rejectId, item_id: itemId, qty: "4" });
  assert.equal(missing.status, 400, "receipt is required");

  const ok = await call("POST", "/purchase-returns", token, { supplier_id: supplierId, goods_receipt_id: grn, warehouse_id: rejectId, item_id: itemId, qty: "4" });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));

  const over = await call("POST", "/purchase-returns", token, { supplier_id: supplierId, goods_receipt_id: grn, warehouse_id: rejectId, item_id: itemId, qty: "7" });
  assert.equal(over.status, 400);
  assert.match(over.body.message, /only 6\.000 can still be returned/);

  const rest = await call("POST", "/purchase-returns", token, { supplier_id: supplierId, goods_receipt_id: grn, warehouse_id: rejectId, item_id: itemId, qty: "6" });
  assert.equal(rest.status, 201, JSON.stringify(rest.body));

  const list = await call("GET", "/purchase-returns", token);
  const mine = list.body.filter((r: { goods_receipt_id: string }) => r.goods_receipt_id === grn);
  assert.equal(mine.length, 2);
  assert.ok(mine.every((r: { receipt_number: string }) => /^GR\//.test(r.receipt_number)));
});

test("an item not on the receipt, or a different supplier's receipt, is refused", async () => {
  const grn = await receive(supplierId, itemId, "5", "5");
  await stockRejected(otherItemId, "3");
  const wrongItem = await call("POST", "/purchase-returns", token, { supplier_id: supplierId, goods_receipt_id: grn, warehouse_id: rejectId, item_id: otherItemId, qty: "1" });
  assert.equal(wrongItem.status, 400);
  assert.match(wrongItem.body.message, /not on receipt/);
  const wrongSupplier = await call("POST", "/purchase-returns", token, { supplier_id: otherSupplierId, goods_receipt_id: grn, warehouse_id: rejectId, item_id: itemId, qty: "1" });
  assert.equal(wrongSupplier.status, 400);
  assert.match(wrongSupplier.body.message, /different supplier/);
});

test("a reversed receipt takes no returns", async () => {
  const grn = await receive(supplierId, itemId, "8", "5");
  assert.equal((await call("POST", `/goods-receipts/${grn}/reverse`, token, { doc_date: "2026-12-15" })).status, 201);
  const r = await call("POST", "/purchase-returns", token, { supplier_id: supplierId, goods_receipt_id: grn, warehouse_id: rejectId, item_id: itemId, qty: "1" });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /has been reversed/);
});

test("a receipt takes its financial year from its date; a date outside every year is refused", async () => {
  const r = await call("POST", "/goods-receipts", token, {
    supplier_id: supplierId, warehouse_id: rawId, doc_date: "2030-01-01",
    documents: [], rate_alert_acknowledged: true, lines: [{ item_id: itemId, qty: "1", unit_rate: "1" }],
  });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /no financial year covers 2030-01-01/);
  const ok = await call("POST", "/goods-receipts", token, {
    supplier_id: supplierId, warehouse_id: rawId, doc_date: "2026-12-14",
    documents: [], rate_alert_acknowledged: true, lines: [{ item_id: itemId, qty: "1", unit_rate: "1" }],
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.match(ok.body.doc_number, /^GR\/2026-27\//);
});
