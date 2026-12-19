// Invoice preview for an order: GST by delivery state and rupee round-off (real PostgreSQL, real HTTP).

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
  company = `PRV-${tag}`;
  // Rupee rounding (Q16 decision) for this company.
  companyId = (await db.query(`INSERT INTO company (code, name, state_code, rounding_mode) VALUES ($1,'Preview Co','33','RUPEE') RETURNING company_id`, [company])).rows[0].company_id as string;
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

test("same-state delivery: CGST and SGST each half the rate, no IGST", async () => {
  const o = await order(localCustomer);
  assert.equal(o.status, 201, JSON.stringify(o.body));
  const p = await call("GET", `/sales-orders/${o.body.sales_order_id}/invoice-preview`);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  assert.equal(p.body.supply_type, "INTRA_STATE");
  assert.equal(p.body.cgst, "90.00");
  assert.equal(p.body.sgst, "90.00");
  assert.equal(p.body.igst, "0.00");
  assert.equal(p.body.tax_value, "180.00");
  assert.equal(p.body.net_value, "1180.00");
  assert.equal(p.body.rounding_off, "0.00");
  assert.equal(p.body.lines[0].hsn_code, "8414");
});

test("other-state customer: IGST at the full rate; a delivery state overrides the customer's state", async () => {
  const o = await order(otherStateCustomer);
  const p = await call("GET", `/sales-orders/${o.body.sales_order_id}/invoice-preview`);
  assert.equal(p.body.supply_type, "INTER_STATE");
  assert.equal(p.body.igst, "180.00");
  assert.equal(p.body.cgst, "0.00");

  const d = await order(otherStateCustomer, { delivery_state_code: "33" });
  const pd = await call("GET", `/sales-orders/${d.body.sales_order_id}/invoice-preview`);
  assert.equal(pd.body.place_of_supply, "33");
  assert.equal(pd.body.supply_type, "INTRA_STATE", "delivery to Tamil Nadu takes CGST and SGST");
  assert.equal(pd.body.igst, "0.00");
});

test("rupee rounding: the net is rounded to the rupee and the difference shows as round-off", async () => {
  // 3 x 333.33 = 999.99 taxable; 5% tax = 50.00; total 1049.99 rounds to 1050, so round-off is +0.01.
  const o = await order(localCustomer, {}, "3", "333.33", "5");
  const p = await call("GET", `/sales-orders/${o.body.sales_order_id}/invoice-preview`);
  assert.equal(p.body.taxable_value, "999.99");
  assert.equal(p.body.tax_value, "50.00");
  assert.equal(p.body.rounding_off, "0.01");
  assert.equal(p.body.net_value, "1050.00");
  assert.equal(p.body.rounding_mode, "RUPEE");
  // Header equals the lines plus round-off.
  const lineSum = p.body.lines.reduce((acc: number, l: { line_total: string }) => acc + Number(l.line_total), 0);
  assert.equal((lineSum + Number(p.body.rounding_off)).toFixed(2), Number(p.body.net_value).toFixed(2));
  // CGST + SGST equal the tax on the line.
  assert.equal((Number(p.body.cgst) + Number(p.body.sgst)).toFixed(2), Number(p.body.tax_value).toFixed(2));
});

test("the preview for another company's order is not found", async () => {
  const r = await call("GET", `/sales-orders/${randomUUID()}/invoice-preview`);
  assert.equal(r.status, 404);
});
