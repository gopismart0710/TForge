// Delivery schedule on a customer order line: dated slots that add up to the line quantity. The planner raises
// production orders against a slot, which caps what can be raised and takes the due date from the slot.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { seedDemo, type DemoLogin } from "../../../scripts/seed-demo.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const CODE = `DEMO-S${randomUUID().slice(0, 6)}`;
let db: pg.Pool;
let server: Server;
let base: string;
let companyId: string;
let plantId: string;
let hvItem: string;
let hvUom: string;
let customerId: string;
let fyId: string;
let bomVersionId: string;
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

async function approvedLine(qty: number): Promise<string> {
  const so = (await db.query(
    `INSERT INTO sales_order (company_id, plant_id, fy_id, doc_number, doc_date, order_type, customer_id, status, total_value)
     VALUES ($1,$2,$3,$4,'2026-12-17','REGULAR',$5,'APPROVED',0) RETURNING sales_order_id`,
    [companyId, plantId, fyId, `SO-SCH-${randomUUID().slice(0, 6)}`, customerId])).rows[0].sales_order_id as string;
  return (await db.query(
    `INSERT INTO sales_order_line (sales_order_id, line_no, item_id, uom_id, ordered_qty, rate, discount_pct, line_value, tax_rate_pct)
     VALUES ($1,1,$2,$3,$4,1500,0,$5,18) RETURNING sales_order_line_id`,
    [so, hvItem, hvUom, qty, qty * 1500])).rows[0].sales_order_line_id as string;
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const seeded = await seedDemo(db, CODE);
  companyId = seeded.companyId;
  plantId = seeded.plantId;
  hvItem = (await db.query(`SELECT item_id FROM item WHERE company_id = $1 AND code = 'HV-100'`, [companyId])).rows[0].item_id as string;
  hvUom = (await db.query(`SELECT base_uom_id FROM item WHERE item_id = $1`, [hvItem])).rows[0].base_uom_id as string;
  customerId = (await db.query(`SELECT customer_id FROM customer WHERE company_id = $1 ORDER BY code LIMIT 1`, [companyId])).rows[0].customer_id as string;
  fyId = (await db.query(`SELECT fy_id FROM financial_year WHERE company_id = $1 LIMIT 1`, [companyId])).rows[0].fy_id as string;
  bomVersionId = (await db.query(
    `SELECT bv.bom_version_id FROM bom_version bv JOIN bom_header bh USING (bom_id) WHERE bh.parent_item_id = $1 AND bv.status = 'APPROVED'`,
    [hvItem])).rows[0].bom_version_id as string;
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

test("a 15,000 unit line is split into dated slots that add up to the line", async () => {
  const line = await approvedLine(15000);
  const dates = ["2027-01-10", "2027-01-17", "2027-01-24", "2027-01-31", "2027-02-07", "2027-02-14"];
  // Five slots of 2,500 make only 12,500: refused.
  const five = dates.slice(0, 5).map((d) => ({ due_date: d, qty: "2500" }));
  const short = await call("PUT", `/sales-order-lines/${line}/schedule`, tokens.sales, { slots: five });
  assert.equal(short.status, 400, JSON.stringify(short.body));
  assert.equal(short.body.code, "VALIDATION");

  // Six slots of 2,500 make exactly 15,000: accepted.
  const six = dates.map((d) => ({ due_date: d, qty: "2500" }));
  const ok = await call("PUT", `/sales-order-lines/${line}/schedule`, tokens.sales, { slots: six });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.total, "15000.000");

  const read = await call("GET", `/sales-order-lines/${line}/schedule`, tokens.sales);
  assert.equal(read.status, 200);
  assert.equal(read.body.slots.length, 6);
  assert.equal(read.body.slots[0].due_date, "2027-01-10");
  assert.equal(read.body.slots[0].raised_qty, "0.000");
});

test("slot dates must go forward", async () => {
  const line = await approvedLine(10);
  const r = await call("PUT", `/sales-order-lines/${line}/schedule`, tokens.sales, {
    slots: [{ due_date: "2027-03-02", qty: "5" }, { due_date: "2027-03-01", qty: "5" }],
  });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "VALIDATION");
});

test("a production order is raised against a slot and takes its date", async () => {
  const line = await approvedLine(10);
  const put = await call("PUT", `/sales-order-lines/${line}/schedule`, tokens.sales, {
    slots: [{ due_date: "2027-03-10", qty: "6" }, { due_date: "2027-03-20", qty: "4" }],
  });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  const slotId = (await db.query(
    `SELECT schedule_id FROM sales_order_schedule WHERE sales_order_line_id = $1 AND seq_no = 1`, [line])).rows[0].schedule_id as string;

  const raised = await call("POST", "/production-orders", tokens.production, {
    bom_version_id: bomVersionId, plant_id: plantId, doc_date: "2026-12-17", qty: "6", schedule_id: slotId,
  });
  assert.equal(raised.status, 201, JSON.stringify(raised.body));
  assert.equal(raised.body.due_date, "2027-03-10");
  assert.equal(raised.body.source_type, "SALES");
  assert.equal(raised.body.schedule_id, slotId);

  // The slot is now full: nothing more can be raised against it.
  const extra = await call("POST", "/production-orders", tokens.production, {
    bom_version_id: bomVersionId, plant_id: plantId, doc_date: "2026-12-17", qty: "1", schedule_id: slotId,
  });
  assert.equal(extra.status, 400);
  assert.equal(extra.body.code, "BUSINESS_RULE");
});

test("the schedule cannot change once production is raised against it", async () => {
  const line = await approvedLine(10);
  await call("PUT", `/sales-order-lines/${line}/schedule`, tokens.sales, {
    slots: [{ due_date: "2027-04-01", qty: "4" }, { due_date: "2027-04-08", qty: "6" }],
  });
  const slotId = (await db.query(
    `SELECT schedule_id FROM sales_order_schedule WHERE sales_order_line_id = $1 AND seq_no = 2`, [line])).rows[0].schedule_id as string;
  const raised = await call("POST", "/production-orders", tokens.production, {
    bom_version_id: bomVersionId, plant_id: plantId, doc_date: "2026-12-17", qty: "2", schedule_id: slotId,
  });
  assert.equal(raised.status, 201, JSON.stringify(raised.body));

  const changed = await call("PUT", `/sales-order-lines/${line}/schedule`, tokens.sales, {
    slots: [{ due_date: "2027-04-01", qty: "10" }],
  });
  assert.equal(changed.status, 400);
  assert.equal(changed.body.code, "BUSINESS_RULE");
});

test("an unknown schedule slot is refused", async () => {
  const r = await call("POST", "/production-orders", tokens.production, {
    bom_version_id: bomVersionId, plant_id: plantId, doc_date: "2026-12-17", qty: "1", schedule_id: randomUUID(),
  });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "REFERENCE");
});
