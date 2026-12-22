// Delivery schedule saved with a sales order line: slots must add up to the line qty and go forward in date (real PostgreSQL, real HTTP).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "preview-password-123";

let db: pg.Pool;
let server: Server;
let base: string;
let company: string;
let companyId: string;
let plantId: string;
let fyId: string;
let localCustomer: string;
let otherStateCustomer: string;
let itemId: string;
let uomId: string;
let token: string;

async function call(method: string, path: string, body?: unknown) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (method === "POST") headers["idempotency-key"] = randomUUID();
  const res = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const order = (customer: string, extra: Record<string, unknown> = {}, qty = "10", rate = "100", tax = "18") =>
  call("POST", "/sales-orders", { customer_po_no: "TEST-PO-1",
    customer_id: customer, plant_id: plantId, fy_id: fyId, doc_date: "2026-12-12", order_type: "REGULAR",
    lines: [{ item_id: itemId, uom_id: uomId, qty, rate, discount_pct: "0", tax_rate_pct: tax }],
    ...extra,
  });

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 5 });
  const tag = randomUUID().slice(0, 8);
  company = `SCH-${tag}`;
  // Rupee rounding (Q16 decision) for this company.
  companyId = (await db.query(`INSERT INTO company (code, name, state_code, rounding_mode) VALUES ($1,'Schedule Co','33','RUPEE') RETURNING company_id`, [company])).rows[0].company_id as string;
  plantId = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
  fyId = (await db.query(`INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [companyId])).rows[0].fy_id as string;
  localCustomer = (await db.query(`INSERT INTO customer (company_id, code, name, state_code) VALUES ($1,'C-LOCAL','Local','33') RETURNING customer_id`, [companyId])).rows[0].customer_id as string;
  otherStateCustomer = (await db.query(`INSERT INTO customer (company_id, code, name, state_code) VALUES ($1,'C-OUT','Out of state','27') RETURNING customer_id`, [companyId])).rows[0].customer_id as string;
  const cat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'FG','Finished','FINISHED') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  uomId = (await db.query(`INSERT INTO uom (company_id, code) VALUES ($1,'NOS') RETURNING uom_id`, [companyId])).rows[0].uom_id as string;
  itemId = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id, hsn_code) VALUES ($1,'FG1','FG1',$2,$3,'8414') RETURNING item_id`, [companyId, cat, uomId])).rows[0].item_id as string;

  const roleId = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,'SALES','Sales') RETURNING role_id`, [companyId])).rows[0].role_id as string;
  for (const p of ["SALES_ORDER.CREATE", "SALES_ORDER.VIEW"]) {
    await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = $2`, [roleId, p]);
  }
  const userId = (await db.query(`INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,'sales','sales',$2) RETURNING user_id`, [companyId, await hashPassword(PASSWORD)])).rows[0].user_id as string;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [userId, roleId, plantId]);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  token = (await call("POST", "/auth/login", { company, username: "sales", password: PASSWORD })).body.token as string;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});


test("a schedule saved with the order: slots add up to the line qty and are stored in date order", async () => {
  const o = await order(localCustomer, { lines: [{ item_id: itemId, uom_id: uomId, qty: "10", rate: "100", discount_pct: "0", tax_rate_pct: "18",
    schedule: [{ due_date: "2027-01-05", qty: "4" }, { due_date: "2027-01-20", qty: "6" }] }] });
  assert.equal(o.status, 201, JSON.stringify(o.body));
  const rows = (await db.query(
    `SELECT s.seq_no, s.due_date::text AS due, s.qty::text AS qty FROM sales_order_schedule s
       JOIN sales_order_line l ON l.sales_order_line_id = s.sales_order_line_id
      WHERE l.sales_order_id = $1 ORDER BY s.seq_no`, [o.body.sales_order_id])).rows;
  assert.deepEqual(rows, [{ seq_no: 1, due: "2027-01-05", qty: "4.000" }, { seq_no: 2, due: "2027-01-20", qty: "6.000" }]);
});

test("a schedule that does not add up to the line qty refuses the whole order", async () => {
  const before = (await db.query(`SELECT count(*)::int AS n FROM sales_order WHERE customer_po_no = 'TEST-PO-1' AND company_id = $1`, [companyId])).rows[0].n as number;
  const o = await order(localCustomer, { lines: [{ item_id: itemId, uom_id: uomId, qty: "10", rate: "100", discount_pct: "0", tax_rate_pct: "18",
    schedule: [{ due_date: "2027-01-05", qty: "4" }, { due_date: "2027-01-20", qty: "5" }] }] });
  assert.equal(o.status, 400, JSON.stringify(o.body));
  const after = (await db.query(`SELECT count(*)::int AS n FROM sales_order WHERE customer_po_no = 'TEST-PO-1' AND company_id = $1`, [companyId])).rows[0].n as number;
  assert.equal(after, before, "no order should be left behind");
});

test("slot dates must go forward", async () => {
  const o = await order(localCustomer, { lines: [{ item_id: itemId, uom_id: uomId, qty: "10", rate: "100", discount_pct: "0", tax_rate_pct: "18",
    schedule: [{ due_date: "2027-01-20", qty: "5" }, { due_date: "2027-01-05", qty: "5" }] }] });
  assert.equal(o.status, 400, JSON.stringify(o.body));
});

test("an order with no schedule still saves as before", async () => {
  const o = await order(localCustomer);
  assert.equal(o.status, 201, JSON.stringify(o.body));
});

test("the order planning list carries each line's schedule slots with what is already raised against them", async () => {
  const roleId = (await db.query(`SELECT role_id FROM role WHERE company_id = $1 AND code = 'SALES'`, [companyId])).rows[0].role_id as string;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = 'PRODUCTION.VIEW' ON CONFLICT DO NOTHING`, [roleId]);
  const o = await order(localCustomer, { lines: [{ item_id: itemId, uom_id: uomId, qty: "10", rate: "100", discount_pct: "0", tax_rate_pct: "18",
    schedule: [{ due_date: "2027-02-01", qty: "7" }, { due_date: "2027-02-15", qty: "3" }] }] });
  assert.equal(o.status, 201, JSON.stringify(o.body));
  // The planning list only shows approved orders; this test has no approver, so the status is set directly.
  await db.query(`UPDATE sales_order SET status = 'APPROVED' WHERE sales_order_id = $1`, [o.body.sales_order_id]);
  const lineId = (await db.query(`SELECT sales_order_line_id FROM sales_order_line WHERE sales_order_id = $1`, [o.body.sales_order_id])).rows[0].sales_order_line_id as string;
  const plan = await call("GET", "/order-planning");
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const row = plan.body.queue.find((q: { sales_order_line_id: string }) => q.sales_order_line_id === lineId);
  assert.ok(row, "the order line is in the planning list");
  assert.equal(row.slots.length, 2);
  assert.deepEqual(row.slots.map((x: { due_date: string; qty: string; raised_qty: string }) => [x.due_date, x.qty, x.raised_qty]),
    [["2027-02-01", "7.000", "0"], ["2027-02-15", "3.000", "0"]]);
});
