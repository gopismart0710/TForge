// Order-first planning: the planner allocates free finished stock to a customer order line. Allocated stock is held
// for that line, so other lines cannot take it, and releasing it frees it again.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { seedDemo, type DemoLogin } from "../../../scripts/seed-demo.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const CODE = `DEMO-A${randomUUID().slice(0, 6)}`;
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
let fgWarehouseId: string;
let tokens: Record<string, string>;

async function call(method: string, path: string, t?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}), ...(method === "POST" || method === "PUT" ? { "idempotency-key": randomUUID() } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function approvedLine(qty: number, docNo: string): Promise<string> {
  const so = (await db.query(
    `INSERT INTO sales_order (company_id, plant_id, fy_id, doc_number, doc_date, order_type, customer_id, status, total_value)
     VALUES ($1,$2,$3,$4,$5,'REGULAR',$6,'APPROVED',0) RETURNING sales_order_id`,
    [companyId, plantId, fyId, docNo, TODAY, customerId])).rows[0].sales_order_id as string;
  return (await db.query(
    `INSERT INTO sales_order_line (sales_order_id, line_no, item_id, uom_id, ordered_qty, rate, discount_pct, line_value, tax_rate_pct)
     VALUES ($1,1,$2,$3,$4,1500,0,$5,18) RETURNING sales_order_line_id`,
    [so, hvItem, hvUom, qty, qty * 1500])).rows[0].sales_order_line_id as string;
}

async function allocated(lineId: string): Promise<string> {
  return (await db.query(`SELECT allocated_qty::text AS q FROM sales_order_line WHERE sales_order_line_id = $1`, [lineId])).rows[0].q as string;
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
  fgWarehouseId = (await db.query(
    `INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1,$2,'FGA','FINISHED','Finished (allocation test)') RETURNING warehouse_id`,
    [companyId, plantId])).rows[0].warehouse_id as string;
  // 20 finished units in the plant, none reserved.
  await db.query(
    `INSERT INTO stock_balance (company_id, plant_id, warehouse_id, item_id, on_hand_qty, reserved_qty) VALUES ($1,$2,$3,$4,20,0)`,
    [companyId, plantId, fgWarehouseId, hvItem]);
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

test("the planner allocates free stock to a customer order line", async () => {
  const a = await approvedLine(12, `SO-AL-${randomUUID().slice(0, 4)}`);
  const r = await call("POST", `/sales-order-lines/${a}/allocate`, tokens.production, { qty: "12" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(await allocated(a), "12.000");
});

test("a second line cannot take stock already allocated to another line", async () => {
  // Free finished stock in the plant (the demo company already holds some HV-100) less the 12 allocated above.
  const onHand = Number((await db.query(
    `SELECT COALESCE(sum(sb.on_hand_qty - sb.reserved_qty), 0)::text AS q FROM stock_balance sb JOIN warehouse w ON w.warehouse_id = sb.warehouse_id
      WHERE sb.company_id = $1 AND sb.plant_id = $2 AND sb.item_id = $3 AND w.kind = 'FINISHED'`, [companyId, plantId, hvItem])).rows[0].q);
  const unallocated = onHand - 12;
  const b = await approvedLine(unallocated + 1, `SO-AL-${randomUUID().slice(0, 4)}`);
  const r = await call("POST", `/sales-order-lines/${b}/allocate`, tokens.production, { qty: String(unallocated + 1) });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "BUSINESS_RULE");
  assert.equal(await allocated(b), "0.000");
});

test("a line cannot be allocated more than its open quantity", async () => {
  const c = await approvedLine(3, `SO-AL-${randomUUID().slice(0, 4)}`);
  const r = await call("POST", `/sales-order-lines/${c}/allocate`, tokens.production, { qty: "4" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "BUSINESS_RULE");
});

test("releasing allocation frees the stock for another line", async () => {
  const d = await approvedLine(6, `SO-AL-${randomUUID().slice(0, 4)}`);
  const first = (await db.query(
    `SELECT sol.sales_order_line_id FROM sales_order_line sol JOIN sales_order so ON so.sales_order_id = sol.sales_order_id
      WHERE so.company_id = $1 AND sol.allocated_qty = 12 LIMIT 1`, [companyId])).rows[0].sales_order_line_id as string;
  const rel = await call("POST", `/sales-order-lines/${first}/release`, tokens.production, { qty: "5" });
  assert.equal(rel.status, 200, JSON.stringify(rel.body));
  assert.equal(await allocated(first), "7.000");
  const r = await call("POST", `/sales-order-lines/${d}/allocate`, tokens.production, { qty: "6" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test("releasing more than is allocated on the line is refused", async () => {
  const line = (await db.query(
    `SELECT sol.sales_order_line_id FROM sales_order_line sol JOIN sales_order so ON so.sales_order_id = sol.sales_order_id
      WHERE so.company_id = $1 AND sol.allocated_qty = 7 LIMIT 1`, [companyId])).rows[0].sales_order_line_id as string;
  const r = await call("POST", `/sales-order-lines/${line}/release`, tokens.production, { qty: "8" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "BUSINESS_RULE");
});

test("only the planner can allocate; the store keeper cannot", async () => {
  const e = await approvedLine(1, `SO-AL-${randomUUID().slice(0, 4)}`);
  const r = await call("POST", `/sales-order-lines/${e}/allocate`, tokens.store, { qty: "1" });
  assert.equal(r.status, 403);
});

test("the order-planning queue lists open lines with what is allocated and what is free", async () => {
  const r = await call("GET", "/order-planning", tokens.production);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(Array.isArray(r.body.queue) && r.body.queue.length > 0);
  const withAlloc = r.body.queue.find((x: { allocated_qty: string }) => x.allocated_qty === "7.000");
  assert.ok(withAlloc, "the line with 7 allocated is in the queue");
  assert.ok(Array.isArray(r.body.reserve));
});
