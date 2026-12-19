// Sales orders, approval with the credit check, receipts and credit position (real PostgreSQL, real HTTP).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "sales-password-123";

let db: pg.Pool;
let server: Server;
let base: string;
let company: string;
let companyId: string;
let plantId: string;
let fyId: string;
let customerId: string;
let itemId: string;
let uomId: string;
let salesToken: string;
let approverToken: string;
let overriderToken: string;
let orderId: string;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  if (method === "POST" && !path.startsWith("/auth/")) headers["idempotency-key"] = randomUUID();
  const res = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const orderBody = () => ({
  customer_po_no: "TEST-PO-1", customer_id: customerId, plant_id: plantId, fy_id: fyId, doc_date: "2026-12-12", order_type: "REGULAR",
  lines: [{ item_id: itemId, uom_id: uomId, qty: "10", rate: "100", discount_pct: "0", tax_rate_pct: "18" }],
});

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 5 });
  const tag = randomUUID().slice(0, 8);
  company = `SLS-${tag}`;
  companyId = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Sales Co','33') RETURNING company_id`, [company])).rows[0].company_id as string;
  plantId = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
  fyId = (await db.query(`INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [companyId])).rows[0].fy_id as string;
  customerId = (await db.query(
    `INSERT INTO customer (company_id, code, name, state_code, credit_limit) VALUES ($1,'C1','Buyer','33',1000) RETURNING customer_id`, [companyId])).rows[0].customer_id as string;
  const cat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'FG','Finished','FINISHED') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  uomId = (await db.query(`INSERT INTO uom (company_id, code) VALUES ($1,'NOS') RETURNING uom_id`, [companyId])).rows[0].uom_id as string;
  itemId = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,'FG1','FG1',$2,$3) RETURNING item_id`, [companyId, cat, uomId])).rows[0].item_id as string;

  const hash = await hashPassword(PASSWORD);
  const role = async (code: string, perms: string[]) => {
    const r = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,$2,$2) RETURNING role_id`, [companyId, code])).rows[0].role_id as string;
    for (const p of perms) await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = $2`, [r, p]);
    return r;
  };
  const mk = async (username: string, roleId: string) => {
    const id = (await db.query(`INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [companyId, username, hash])).rows[0].user_id as string;
    await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [id, roleId, plantId]);
    return id;
  };
  const sales = await role("SALES", ["SALES_ORDER.CREATE", "SALES_ORDER.VIEW", "SALES_ORDER.APPROVE", "RECEIPT.CREATE", "RECEIPT.VIEW"]);
  const approver = await role("SO_APPROVER", ["SALES_ORDER.VIEW", "SALES_ORDER.APPROVE", "RECEIPT.VIEW"]);
  await mk("sales", sales);
  const approverId = await mk("approver", approver);
  const overriderId = await mk("overrider", approver);
  await db.query(`INSERT INTO approval_grant (company_id, user_id, approval_type) VALUES ($1,$2,'CREDIT_OVERRIDE')`, [companyId, overriderId]);
  void approverId;

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const login = async (u: string) => (await call("POST", "/auth/login", undefined, { company, username: u, password: PASSWORD })).body.token as string;
  salesToken = await login("sales");
  approverToken = await login("approver");
  overriderToken = await login("overrider");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("an order is stored with each line's value and the GST-inclusive total", async () => {
  const r = await call("POST", "/sales-orders", salesToken, orderBody());
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.taxable_value, "1000.00");
  assert.equal(r.body.tax_value, "180.00");
  assert.equal(r.body.total_value, "1180.00");
  assert.equal(r.body.status, "DRAFT");
  assert.match(r.body.doc_number, /^SO|\d/);
  orderId = r.body.sales_order_id;
  const line = (await db.query(`SELECT line_value FROM sales_order_line WHERE sales_order_id = $1`, [orderId])).rows[0];
  assert.equal(line.line_value, "1000.00", "the line value is stored");
});

test("an order with a discount and a foreign item is handled correctly", async () => {
  const body = orderBody();
  body.lines[0].discount_pct = "10";
  const r = await call("POST", "/sales-orders", salesToken, body);
  assert.equal(r.status, 201);
  assert.equal(r.body.taxable_value, "900.00", "10% discount on 1000");
  const other = await db.query(`SELECT company_id FROM company WHERE company_id <> $1 LIMIT 1`, [companyId]);
  void other;
  const foreign = { ...orderBody(), lines: [{ ...orderBody().lines[0], item_id: randomUUID() }] };
  const bad = await call("POST", "/sales-orders", salesToken, foreign);
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, "REFERENCE");
});

test("the person who created an order cannot approve it", async () => {
  const r = await call("POST", `/sales-orders/${orderId}/approve`, salesToken, {});
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "SAME_USER_APPROVAL");
});

test("an order over the credit limit is refused; the approver cannot override without a grant", async () => {
  const over = await call("POST", `/sales-orders/${orderId}/approve`, approverToken, {});
  assert.equal(over.status, 400);
  assert.equal(over.body.code, "CREDIT_LIMIT_EXCEEDED");
  const noGrant = await call("POST", `/sales-orders/${orderId}/approve`, approverToken, { override: true });
  assert.equal(noGrant.status, 400);
  assert.equal(noGrant.body.code, "APPROVAL_NOT_GRANTED");
});

test("an approver with the credit override grant approves over the limit; the override is audited", async () => {
  const r = await call("POST", `/sales-orders/${orderId}/approve`, overriderToken, { override: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, "APPROVED");
  assert.equal(r.body.credit_override_by !== null, true);
  const audit = (await db.query(
    `SELECT count(*)::int AS n FROM audit_log WHERE action = 'CREDIT_OVERRIDE' AND entity_id = $1`, [orderId])).rows[0].n as number;
  assert.equal(audit, 1);
});

test("a receipt reduces the customer's outstanding and frees credit", async () => {
  const before = await call("GET", `/customers/${customerId}/credit`, salesToken);
  assert.equal(before.status, 200);
  const rc = await call("POST", "/sales-receipts", salesToken, { customer_id: customerId, plant_id: plantId, fy_id: fyId, doc_date: "2026-12-12", amount: "500" });
  assert.equal(rc.status, 201, JSON.stringify(rc.body));
  const after = await call("GET", `/customers/${customerId}/credit`, salesToken);
  assert.equal(after.body.outstanding, "-500.00");
  assert.equal(after.body.available, "1500.00");
  assert.equal(after.body.limit_applies, true);
});

test("a within-limit order is approved by an approver without an override", async () => {
  const created = await call("POST", "/sales-orders", salesToken, orderBody());
  assert.equal(created.status, 201);
  const r = await call("POST", `/sales-orders/${created.body.sales_order_id}/approve`, approverToken, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.credit_override_by, null);
});

test("receipts need a positive amount and a customer of this company", async () => {
  const zero = await call("POST", "/sales-receipts", salesToken, { customer_id: customerId, plant_id: plantId, fy_id: fyId, doc_date: "2026-12-12", amount: "0" });
  assert.equal(zero.status, 400);
  assert.equal(zero.body.code, "VALIDATION");
  const foreign = await call("POST", "/sales-receipts", salesToken, { customer_id: randomUUID(), plant_id: plantId, fy_id: fyId, doc_date: "2026-12-12", amount: "10" });
  assert.equal(foreign.body.code, "REFERENCE");
});

test("a receipt cannot be changed or deleted", async () => {
  const id = (await db.query(`SELECT sales_receipt_id FROM sales_receipt WHERE company_id = $1 LIMIT 1`, [companyId])).rows[0].sales_receipt_id as string;
  await assert.rejects(db.query(`UPDATE sales_receipt SET amount = 1 WHERE sales_receipt_id = $1`, [id]));
  await assert.rejects(db.query(`DELETE FROM sales_receipt WHERE sales_receipt_id = $1`, [id]));
});
