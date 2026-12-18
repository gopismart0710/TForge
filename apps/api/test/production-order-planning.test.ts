// Production planning: each production order is against a customer order line or for reserve stock, has a due
// date, and the planning table shows per product what customers want, the reserve target, what is available and
// in production, and how much still has to be produced.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { seedDemo, type DemoLogin } from "../../../scripts/seed-demo.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const CODE = `DEMO-P${randomUUID().slice(0, 6)}`;
const TODAY = "2026-12-17";
let db: pg.Pool;
let server: Server;
let base: string;
let companyId: string;
let plantId: string;
let hvItem: string;
let hvUom: string;
let customerId: string;
let fyId: string;
let tokens: Record<string, string>;
let firstLine: string;

async function call(method: string, path: string, t?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}), ...(method === "POST" || method === "PUT" ? { "idempotency-key": randomUUID() } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

// A customer order line for HV-100 inserted directly (the sales order screens are tested elsewhere).
async function insertSalesLine(qty: number, status: string, docNo: string): Promise<string> {
  const so = (await db.query(
    `INSERT INTO sales_order (company_id, plant_id, fy_id, doc_number, doc_date, order_type, customer_id, status, total_value)
     VALUES ($1,$2,$3,$4,$5,'REGULAR',$6,$7,0) RETURNING sales_order_id`,
    [companyId, plantId, fyId, docNo, TODAY, customerId, status])).rows[0].sales_order_id as string;
  const line = (await db.query(
    `INSERT INTO sales_order_line (sales_order_id, line_no, item_id, uom_id, ordered_qty, rate, discount_pct, line_value, tax_rate_pct)
     VALUES ($1,1,$2,$3,$4,1500,0,$5,18) RETURNING sales_order_line_id`,
    [so, hvItem, hvUom, qty, qty * 1500])).rows[0].sales_order_line_id as string;
  return line;
}


// Production orders are created SUBMITTED and need an approver; these planning tests check planning, so approve in the database.
async function createOrder(token: string, body: unknown) {
  const r = await call("POST", "/production-orders", token, body);
  if (r.status === 201) await db.query(`UPDATE production_order SET status = 'APPROVED' WHERE production_order_id = $1`, [r.body.production_order_id]);
  return r;
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const seeded = await seedDemo(db, CODE);
  companyId = seeded.companyId;
  plantId = seeded.plantId;
  hvItem = (await db.query(`SELECT item_id FROM item WHERE company_id = $1 AND code = 'HV-100'`, [companyId])).rows[0].item_id;
  hvUom = (await db.query(`SELECT base_uom_id FROM item WHERE item_id = $1`, [hvItem])).rows[0].base_uom_id;
  customerId = (await db.query(`SELECT customer_id FROM customer WHERE company_id = $1 ORDER BY code LIMIT 1`, [companyId])).rows[0].customer_id;
  fyId = (await db.query(`SELECT fy_id FROM financial_year WHERE company_id = $1 LIMIT 1`, [companyId])).rows[0].fy_id;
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

test("planning shows what is wanted, available and in production, and what to produce", async () => {
  const salesLine = await insertSalesLine(5, "APPROVED", "SO-PLAN-1");
  firstLine = salesLine;
  const r = await call("GET", "/production-planning", tokens.production);
  assert.equal(r.status, 200);
  const row = r.body.find((x: { item_code: string }) => x.item_code === "HV-100");
  assert.ok(row, "HV-100 appears in planning");
  assert.equal(Number(row.open_so_qty), 5);
  assert.equal(Number(row.reserve_target), 0);
  const available = Number(row.available_qty);
  assert.ok(available >= 0);
  assert.equal(Number(row.to_produce_qty), Math.max(0, 5 - available));
  assert.ok(row.open_lines.some((l: { sales_order_line_id: string }) => l.sales_order_line_id === salesLine));
});

test("reserve target is set by a planner and adds to what has to be produced", async () => {
  const denied = await call("PUT", `/production-reserve-targets/${hvItem}`, tokens.store, { target_qty: "25" });
  assert.equal(denied.status, 403, "store keeper cannot set the reserve");
  const set = await call("PUT", `/production-reserve-targets/${hvItem}`, tokens.owner, { target_qty: "25" });
  assert.equal(set.status, 200);
  const r = await call("GET", "/production-planning", tokens.owner);
  const row = r.body.find((x: { item_code: string }) => x.item_code === "HV-100");
  assert.equal(Number(row.reserve_target), 25);
  const expected = Math.max(0, 5 + 25 - Number(row.available_qty) - Number(row.in_production_qty));
  assert.equal(Number(row.to_produce_qty), expected);
  const bad = await call("PUT", `/production-reserve-targets/${hvItem}`, tokens.owner, { target_qty: "-3" });
  assert.equal(bad.status, 400);
});

test("production order against a customer order line carries the line, source and due date", async () => {
  const line = firstLine;
  const bv = (await db.query(`SELECT bv.bom_version_id FROM bom_version bv JOIN bom_header bh USING (bom_id) WHERE bh.parent_item_id = $1 AND bv.status = 'APPROVED'`, [hvItem])).rows[0].bom_version_id as string;
  const due = "2027-01-15";
  const created = await createOrder(tokens.production, {
    bom_version_id: bv, plant_id: plantId, doc_date: TODAY, qty: "5", sales_order_line_id: line, due_date: due,
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.source_type, "SALES");
  assert.equal(created.body.due_date, due);
  const list = await call("GET", "/production-orders", tokens.production);
  const po = list.body.find((x: { doc_number: string }) => x.doc_number === created.body.doc_number);
  assert.equal(po.source_type, "SALES");
  assert.equal(po.sales_order_no, "SO-PLAN-1");
  assert.equal(po.due_date, due);
  // It now counts as in production in the planning table.
  const planning = await call("GET", "/production-planning", tokens.owner);
  const row = planning.body.find((x: { item_code: string }) => x.item_code === "HV-100");
  assert.equal(Number(row.in_production_qty), 5);
});

test("reserve production order has no customer line", async () => {
  const bv = (await db.query(`SELECT bv.bom_version_id FROM bom_version bv JOIN bom_header bh USING (bom_id) WHERE bh.parent_item_id = $1 AND bv.status = 'APPROVED'`, [hvItem])).rows[0].bom_version_id as string;
  const created = await createOrder(tokens.production, { bom_version_id: bv, plant_id: plantId, doc_date: TODAY, qty: "10" });
  assert.equal(created.status, 201);
  assert.equal(created.body.source_type, "RESERVE");
  assert.equal(created.body.due_date, null);
  const list = await call("GET", "/production-orders", tokens.production);
  const po = list.body.find((x: { doc_number: string }) => x.doc_number === created.body.doc_number);
  assert.equal(po.source_type, "RESERVE");
  assert.equal(po.sales_order_no, null);
});

test("order cannot be raised against a line on a closed order, or with a due date before the order date", async () => {
  const closedLine = await insertSalesLine(3, "CLOSED", "SO-PLAN-CLOSED");
  const bv = (await db.query(`SELECT bv.bom_version_id FROM bom_version bv JOIN bom_header bh USING (bom_id) WHERE bh.parent_item_id = $1 AND bv.status = 'APPROVED'`, [hvItem])).rows[0].bom_version_id as string;
  const closed = await createOrder(tokens.production, { bom_version_id: bv, plant_id: plantId, doc_date: TODAY, qty: "3", sales_order_line_id: closedLine });
  assert.equal(closed.status, 400);
  assert.equal(closed.body.code, "BUSINESS_RULE");
  const openLine = await insertSalesLine(2, "APPROVED", "SO-PLAN-2");
  const early = await createOrder(tokens.production, { bom_version_id: bv, plant_id: plantId, doc_date: TODAY, qty: "2", sales_order_line_id: openLine, due_date: "2026-12-01" });
  assert.equal(early.status, 400);
  assert.equal(early.body.code, "VALIDATION");
});
