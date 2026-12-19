// Blanket orders: a customer order with a confirmed rate and no committed quantity. Quantity is released
// later, and each release adds to the line, which then follows the normal planning path.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { seedDemo, type DemoLogin } from "../../../scripts/seed-demo.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const CODE = `DEMO-B${randomUUID().slice(0, 6)}`;
let db: pg.Pool;
let server: Server;
let base: string;
let tokens: Record<string, string>;
let plantId: string;
let customerId: string;
let fyId: string;
let hvItem: string;
let hvUom: string;

async function call(method: string, path: string, t?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}), ...(method === "POST" || method === "PUT" ? { "idempotency-key": randomUUID() } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const seeded = await seedDemo(db, CODE);
  plantId = seeded.plantId;
  const companyId = seeded.companyId;
  hvItem = (await db.query(`SELECT item_id FROM item WHERE company_id = $1 AND code = 'HV-100'`, [companyId])).rows[0].item_id as string;
  hvUom = (await db.query(`SELECT base_uom_id FROM item WHERE item_id = $1`, [hvItem])).rows[0].base_uom_id as string;
  customerId = (await db.query(`SELECT customer_id FROM customer WHERE company_id = $1 ORDER BY code LIMIT 1`, [companyId])).rows[0].customer_id as string;
  fyId = (await db.query(`SELECT fy_id FROM financial_year WHERE company_id = $1 LIMIT 1`, [companyId])).rows[0].fy_id as string;
  tokens = {};
  for (const l of seeded.logins as DemoLogin[]) {
    const r = await call("POST", "/auth/login", undefined, { company: CODE, username: l.username, password: l.password });
    assert.equal(r.status, 200, `login ${l.username}`);
    tokens[l.username] = r.body.token as string;
  }
});

after(async () => {
  server?.close();
  await db?.end();
});

const orderBody = (lines: unknown[], type = "BLANKET") => ({
  customer_po_no: "TEST-PO-1", customer_id: customerId, plant_id: plantId, fy_id: fyId, doc_date: "2026-12-18", order_type: type, lines,
});

test("a blanket order starts with confirmed rates and no quantity", async () => {
  const r = await call("POST", "/sales-orders", tokens.sales, orderBody([
    { item_id: hvItem, uom_id: hvUom, qty: "", rate: "1500", discount_pct: "0", tax_rate_pct: "18" },
  ]));
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const line = (await db.query(
    `SELECT ordered_qty::text, rate::text FROM sales_order_line WHERE sales_order_id = $1`, [r.body.sales_order_id])).rows[0];
  assert.equal(line.ordered_qty, "0.000");
  assert.equal(Number(line.rate), 1500);
});

test("a blanket line cannot carry a quantity before release", async () => {
  const r = await call("POST", "/sales-orders", tokens.sales, orderBody([
    { item_id: hvItem, uom_id: hvUom, qty: "5", rate: "1500", discount_pct: "0", tax_rate_pct: "18" },
  ]));
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "VALIDATION");
});

test("a regular order still needs a positive quantity", async () => {
  const r = await call("POST", "/sales-orders", tokens.sales, orderBody([
    { item_id: hvItem, uom_id: hvUom, qty: "", rate: "1500", discount_pct: "0", tax_rate_pct: "18" },
  ], "REGULAR"));
  assert.equal(r.status, 400);
});

test("releases add to the line, are listed, and are refused on other lines and unapproved orders", async () => {
  const so = await call("POST", "/sales-orders", tokens.sales, orderBody([
    { item_id: hvItem, uom_id: hvUom, qty: "", rate: "1500", discount_pct: "0", tax_rate_pct: "18" },
  ]));
  assert.equal(so.status, 201);
  const lineId = (await db.query(`SELECT sales_order_line_id FROM sales_order_line WHERE sales_order_id = $1`, [so.body.sales_order_id])).rows[0].sales_order_line_id as string;

  // Not yet approved: release refused.
  const early = await call("POST", `/sales-order-lines/${lineId}/releases`, tokens.sales, { qty: "10" });
  assert.equal(early.status, 400);

  const ap = await call("POST", `/sales-orders/${so.body.sales_order_id}/approve`, tokens.approver, {});
  assert.equal(ap.status, 200, JSON.stringify(ap.body));

  const r1 = await call("POST", `/sales-order-lines/${lineId}/releases`, tokens.sales, { qty: "10" });
  assert.equal(r1.status, 201, JSON.stringify(r1.body));
  assert.equal(r1.body.ordered_qty, "10.000");
  const r2 = await call("POST", `/sales-order-lines/${lineId}/releases`, tokens.sales, { qty: "2.5" });
  assert.equal(r2.body.ordered_qty, "12.500");

  const list = await call("GET", `/sales-order-lines/${lineId}/releases`, tokens.sales);
  assert.equal(list.status, 200);
  assert.equal(list.body.releases.length, 2);

  // A regular order's line cannot be released.
  const reg = await call("POST", "/sales-orders", tokens.sales, orderBody([
    { item_id: hvItem, uom_id: hvUom, qty: "4", rate: "1500", discount_pct: "0", tax_rate_pct: "18" },
  ], "REGULAR"));
  const regLine = (await db.query(`SELECT sales_order_line_id FROM sales_order_line WHERE sales_order_id = $1`, [reg.body.sales_order_id])).rows[0].sales_order_line_id as string;
  const bad = await call("POST", `/sales-order-lines/${regLine}/releases`, tokens.sales, { qty: "1" });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, "BUSINESS_RULE");

  // A release is a quantity: zero and text are refused.
  const zero = await call("POST", `/sales-order-lines/${lineId}/releases`, tokens.sales, { qty: "0" });
  assert.equal(zero.status, 400);
});

test("a released quantity appears in the planning queue", async () => {
  const so = await call("POST", "/sales-orders", tokens.sales, orderBody([
    { item_id: hvItem, uom_id: hvUom, qty: "", rate: "1500", discount_pct: "0", tax_rate_pct: "18" },
  ]));
  const lineId = (await db.query(`SELECT sales_order_line_id FROM sales_order_line WHERE sales_order_id = $1`, [so.body.sales_order_id])).rows[0].sales_order_line_id as string;
  await call("POST", `/sales-orders/${so.body.sales_order_id}/approve`, tokens.approver, {});
  const rel = await call("POST", `/sales-order-lines/${lineId}/releases`, tokens.sales, { qty: "7" });
  assert.equal(rel.status, 201);
  const plan = await call("GET", "/order-planning", tokens.owner);
  assert.equal(plan.status, 200, JSON.stringify(plan.body));
  const found = JSON.stringify(plan.body).includes(lineId);
  assert.equal(found, true, "released line should be open for planning");
});
