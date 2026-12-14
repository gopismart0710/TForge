// Goods receipt (inward) with the supplier document checklist; stock and receipt carry the same value (real PostgreSQL, real HTTP).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "inward-password-123";

let db: pg.Pool;
let server: Server;
let base: string;
let companyId: string;
let company: string;
let plantId: string;
let fyId: string;
let supplierId: string;
let rawId: string;
let rejectedId: string;
let itemId: string;
let uomId: string;
let adminToken: string;
let clerkToken: string;
let receiptId: string;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  if (method === "POST" && !path.startsWith("/auth/")) headers["idempotency-key"] = randomUUID();
  const res = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const receiptBody = (over: Record<string, unknown> = {}) => ({
  supplier_id: supplierId, warehouse_id: rawId, fy_id: fyId, doc_date: "2026-12-14",
  supplier_invoice_no: "INV-7781", supplier_invoice_date: "2026-12-13",
  documents: ["INVOICE", "EWAY_BILL"],
  lines: [
    { item_id: itemId, qty: "100", unit_rate: "12.5" },
    { item_id: itemId, qty: "50", unit_rate: "3.2" },
  ],
  ...over,
});

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 5 });
  const tag = randomUUID().slice(0, 8);
  company = `GRN-${tag}`;
  companyId = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Inward Co','33') RETURNING company_id`, [company])).rows[0].company_id as string;
  plantId = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
  fyId = (await db.query(`INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [companyId])).rows[0].fy_id as string;
  supplierId = (await db.query(`INSERT INTO supplier (company_id, code, name, state_code) VALUES ($1,'S1','Steel Supplier','33') RETURNING supplier_id`, [companyId])).rows[0].supplier_id as string;
  rawId = (await db.query(`INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1,$2,'RM1','RAW','Raw store') RETURNING warehouse_id`, [companyId, plantId])).rows[0].warehouse_id as string;
  rejectedId = (await db.query(`INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1,$2,'RJ1','REJECTED','Rejected store') RETURNING warehouse_id`, [companyId, plantId])).rows[0].warehouse_id as string;
  const cat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  uomId = (await db.query(`INSERT INTO uom (company_id, code) VALUES ($1,'KG') RETURNING uom_id`, [companyId])).rows[0].uom_id as string;
  itemId = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,'RM-COIL','Coil',$2,$3) RETURNING item_id`, [companyId, cat, uomId])).rows[0].item_id as string;

  const hash = await hashPassword(PASSWORD);
  const role = async (code: string, perms: string[]) => {
    const r = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,$2,$2) RETURNING role_id`, [companyId, code])).rows[0].role_id as string;
    for (const p of perms) await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = $2`, [r, p]);
    return r;
  };
  const mk = async (username: string, roleId: string) => {
    const id = (await db.query(`INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [companyId, username, hash])).rows[0].user_id as string;
    await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [id, roleId, plantId]);
  };
  await mk("admin", await role("STORES", ["GOODS_RECEIPT.CREATE", "GOODS_RECEIPT.VIEW", "SUPPLIER.VIEW", "SUPPLIER.EDIT"]));
  await mk("clerk", await role("VIEWER", ["GOODS_RECEIPT.VIEW", "SUPPLIER.VIEW"]));

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const login = async (u: string) => (await call("POST", "/auth/login", undefined, { company, username: u, password: PASSWORD })).body.token as string;
  adminToken = await login("admin");
  clerkToken = await login("clerk");
});

after(async () => {
  server?.close();
  await db?.end();
});

test("the supplier document rules can be set and read; a viewer cannot change them", async () => {
  const set = await call("POST", `/suppliers/${supplierId}/document-rules`, adminToken, {
    rules: [
      { doc_code: "INVOICE", is_required: true },
      { doc_code: "EWAY_BILL", is_required: true },
      { doc_code: "TEST_CERTIFICATE", is_required: false },
    ],
  });
  assert.equal(set.status, 200);
  const read = await call("GET", `/suppliers/${supplierId}/document-rules`, clerkToken);
  assert.equal(read.status, 200);
  const req = read.body.rules.filter((r: { is_required: boolean }) => r.is_required).map((r: { doc_code: string }) => r.doc_code).sort();
  assert.deepEqual(req, ["EWAY_BILL", "INVOICE"]);
  assert.equal((await call("POST", `/suppliers/${supplierId}/document-rules`, clerkToken, { rules: [] })).status, 403);
  assert.equal((await call("POST", `/suppliers/${supplierId}/document-rules`, adminToken, { rules: [{ doc_code: "BILL", is_required: true }] })).status, 400);
});

test("a receipt without a required document is refused and nothing is stored", async () => {
  const r = await call("POST", "/goods-receipts", adminToken, receiptBody({ documents: ["INVOICE"] }));
  assert.equal(r.status, 400);
  assert.match(r.body.message, /EWAY_BILL/);
  const n = (await db.query(`SELECT count(*)::int AS n FROM goods_receipt WHERE supplier_id = $1`, [supplierId])).rows[0].n;
  assert.equal(n, 0);
});

test("a receipt with the required documents posts stock and the same value on the receipt", async () => {
  const r = await call("POST", "/goods-receipts", adminToken, receiptBody());
  assert.equal(r.status, 201);
  assert.equal(r.body.total_value, "1410.00", "100 x 12.50 + 50 x 3.20");
  receiptId = r.body.goods_receipt_id;

  const detail = await call("GET", `/goods-receipts/${receiptId}`, clerkToken);
  assert.equal(detail.status, 200);
  assert.deepEqual(detail.body.documents, ["EWAY_BILL", "INVOICE"]);
  assert.deepEqual(detail.body.lines.map((l: { line_value: string }) => l.line_value), ["1250.00", "160.00"]);

  const bal = (await db.query(`SELECT on_hand_qty::text, value_amount::text FROM stock_balance WHERE item_id = $1 AND warehouse_id = $2`, [itemId, rawId])).rows[0];
  assert.equal(bal.on_hand_qty, "150.000");
  assert.equal(bal.value_amount, "1410.00", "stock value equals the receipt value");
  const ledger = (await db.query(
    `SELECT COALESCE(sum(value_amount),0)::text AS v FROM stock_ledger WHERE source_doc_type = 'GOODS_RECEIPT' AND source_doc_id = $1`, [receiptId],
  )).rows[0].v;
  assert.equal(ledger, "1410.00");
});

test("the receipt number is in the list and the receipt cannot be changed in the database", async () => {
  const list = await call("GET", "/goods-receipts", clerkToken);
  assert.equal(list.status, 200);
  assert.ok(list.body.some((r: { goods_receipt_id: string }) => r.goods_receipt_id === receiptId));
  await assert.rejects(
    db.query(`UPDATE goods_receipt SET total_value = 1 WHERE goods_receipt_id = $1`, [receiptId]),
    /append-only/,
  );
});

test("bad input is refused: unknown document, a non-raw store, no lines, a bad rate", async () => {
  assert.equal((await call("POST", "/goods-receipts", adminToken, receiptBody({ documents: ["INVOICE", "EWAY_BILL", "BILL"] }))).status, 400);
  assert.equal((await call("POST", "/goods-receipts", adminToken, receiptBody({ warehouse_id: rejectedId }))).status, 400);
  assert.equal((await call("POST", "/goods-receipts", adminToken, receiptBody({ lines: [] }))).status, 400);
  const badRate = receiptBody({ lines: [{ item_id: itemId, qty: "1", unit_rate: "1.23456" }] });
  assert.equal((await call("POST", "/goods-receipts", adminToken, badRate)).status, 400);
});

test("a viewer cannot post a receipt", async () => {
  assert.equal((await call("POST", "/goods-receipts", clerkToken, receiptBody())).status, 403);
});
