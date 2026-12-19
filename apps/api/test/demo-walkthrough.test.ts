// The demo company's walkthrough: sales order -> approval -> dispatch (challan and sales invoice) -> stock.
// Runs the exact steps in docs/DEMO-WALKTHROUGH.md against a freshly seeded demo company.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { seedDemo, type DemoLogin } from "../../../scripts/seed-demo.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const CODE = `DEMO-T${randomUUID().slice(0, 6)}`;
let db: pg.Pool;
let server: Server;
let base: string;
let logins: DemoLogin[];
let companyId: string;
let plantId: string;
let fyId: string;
let rawStore: string;
let wipStore: string;
let fgStore: string;
let bomVersion: string;
let steel: string;
let bearing: string;
let cbe: string;
let blr: string;
let hv: string;
let gb: string;
let tokens: Record<string, string>;
let invoiceOfFirstOrder = "";

async function call(method: string, path: string, t?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}), ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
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
  assert.ok(seeded, "demo company seeded");
  logins = seeded.logins;
  companyId = seeded.companyId;
  plantId = seeded.plantId;
  rawStore = seeded.rawStore;
  wipStore = seeded.wipStore;
  fgStore = seeded.fgStore;
  fyId = (await db.query(`SELECT fy_id FROM financial_year WHERE company_id = $1`, [companyId])).rows[0].fy_id;
  bomVersion = (await db.query(`SELECT bv.bom_version_id FROM bom_version bv JOIN bom_header bh USING (bom_id) JOIN item i ON i.item_id = bh.parent_item_id WHERE i.code = 'HV-100' AND bh.company_id = $1`, [companyId])).rows[0].bom_version_id;
  steel = (await db.query(`SELECT item_id FROM item WHERE company_id = $1 AND code = 'STL-ROD'`, [companyId])).rows[0].item_id;
  bearing = (await db.query(`SELECT item_id FROM item WHERE company_id = $1 AND code = 'BRG-6204'`, [companyId])).rows[0].item_id;
  cbe = (await db.query(`SELECT customer_id FROM customer WHERE company_id = $1 AND code = 'CUST-CBE'`, [companyId])).rows[0].customer_id;
  blr = (await db.query(`SELECT customer_id FROM customer WHERE company_id = $1 AND code = 'CUST-BLR'`, [companyId])).rows[0].customer_id;
  hv = (await db.query(`SELECT item_id FROM item WHERE company_id = $1 AND code = 'HV-100'`, [companyId])).rows[0].item_id;
  gb = (await db.query(`SELECT item_id FROM item WHERE company_id = $1 AND code = 'GB-20'`, [companyId])).rows[0].item_id;
  tokens = {};
  for (const l of logins) {
    const r = await call("POST", "/auth/login", undefined, { company: CODE, username: l.username, password: l.password });
    assert.equal(r.status, 200, `login ${l.username}: ${JSON.stringify(r.body)}`);
    tokens[l.username] = r.body.token as string;
  }
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("demo logins exist; the owner sees the production dashboard, the sales clerk does not", async () => {
  assert.equal(logins.length, 5);
  const owner = await call("GET", "/dashboard/production", tokens.owner);
  assert.equal(owner.status, 200, JSON.stringify(owner.body));
  assert.equal(owner.body.plants.length, 1);
  const clerk = await call("GET", "/dashboard/production", tokens.sales);
  assert.equal(clerk.status, 403);
});

test("production: plan -> cut the job card -> release -> issue materials -> produce 10 valves -> cost", async () => {
  const t = tokens.production;
  const today = (await db.query(`SELECT CURRENT_DATE::text AS d`)).rows[0].d as string;
  // 1. Plan: 10 HV-100 from the approved bill of materials.
  const po = await createOrder(t, { bom_version_id: bomVersion, plant_id: plantId, qty: "10", doc_date: today });
  assert.equal(po.status, 201, JSON.stringify(po.body));
  const poId = po.body.production_order_id as string;
  // 2. Cut a job card for all 10 units.
  const jc = await call("POST", "/job-cards", t, { production_order_id: poId, qty: "10" });
  assert.equal(jc.status, 201, JSON.stringify(jc.body));
  const jobId = jc.body.job_card_id;
  // 3. Release the job card to the shop floor.
  const rel = await call("POST", `/job-cards/${jobId}/release`, t);
  assert.equal(rel.status, 200, JSON.stringify(rel.body));
  // Start the job on the shop floor (running state), then issue materials.
  const start = await call("POST", `/job-cards/${jobId}/entries`, t, { entry_type: "START" });
  assert.equal(start.status, 201, JSON.stringify(start.body));
  // 4. Issue the materials from the raw store to WIP: 2 rods and 1 bearing per valve.
  const iss1 = await call("POST", `/job-cards/${jobId}/issues`, t, { raw_warehouse_id: rawStore, wip_warehouse_id: wipStore, item_id: steel, qty: "20" });
  assert.equal(iss1.status, 201, JSON.stringify(iss1.body));
  const iss2 = await call("POST", `/job-cards/${jobId}/issues`, t, { raw_warehouse_id: rawStore, wip_warehouse_id: wipStore, item_id: bearing, qty: "10" });
  assert.equal(iss2.status, 201, JSON.stringify(iss2.body));
  // 5. Record 9 good valves (one short of the order) with a remark, then complete the job card.
  const out = await call("POST", `/job-cards/${jobId}/outputs`, t, { output_type: "PRODUCED", qty: "9", wip_warehouse_id: wipStore, fg_warehouse_id: fgStore, remark: "one valve short, bearing fitting" });
  assert.equal(out.status, 201, JSON.stringify(out.body));
  assert.equal((await call("POST", `/job-cards/${jobId}/entries`, t, { entry_type: "COMPLETE" })).status, 201);
  // 6. Finished goods: 20 opening + 9 made = 29 for HV-100.
  const fg = (await db.query(`SELECT on_hand_qty::text AS q FROM stock_balance WHERE warehouse_id = $1 AND item_id = (SELECT item_id FROM item WHERE company_id = $2 AND code = 'HV-100')`, [fgStore, companyId])).rows[0];
  assert.equal(fg.q, "29.000");
  // 7. Close the order short: a reason and a remark are needed. Leftover material becomes a return request.
  const short = await call("POST", `/production-orders/${poId}/close`, t, { reason_code: "SHORT_MATERIAL", remark: "one valve short, bearing fitting" });
  assert.equal(short.status, 200, JSON.stringify(short.body));
  assert.equal(short.body.status, "CLOSED");
  // 8. The store confirms the return of 2 rods and 1 bearing from the shop floor.
  const returnId = (await db.query(`SELECT return_request_id FROM material_return_request WHERE production_order_id = $1`, [poId])).rows[0].return_request_id;
  const confirm = await call("POST", `/material-return-requests/${returnId}/confirm`, tokens.store, { raw_warehouse_id: rawStore, wip_warehouse_id: wipStore });
  assert.equal(confirm.status, 200, JSON.stringify(confirm.body));
  // 9. Owner's financial report: 9 valves used 18 rods and 9 bearings (2790). Issued 3100, returned 310.
  const fin = await call("GET", `/production-orders/${poId}/financial`, tokens.owner);
  assert.equal(fin.status, 200, JSON.stringify(fin.body));
  assert.equal(fin.body.order.material_issued, "3100.00");
  assert.equal(fin.body.order.material_returned, "310.00");
  assert.equal(fin.body.order.material_consumed, "2790.00");
  assert.equal(fin.body.order.material_at_shop_floor, "0.00");
});

test("the walkthrough: order (same state) -> approve -> dispatch -> sales invoice", async () => {
  // 1. The sales clerk creates the order: 5 valves at 1500 each, GST 18% (same state, so CGST and SGST).
  const order = await call("POST", "/sales-orders", tokens.sales, { customer_po_no: "TEST-PO-1", 
    customer_id: cbe, plant_id: plantId, fy_id: fyId, doc_date: "2026-12-16", customer_po_no: "PO-CBE-001",
    lines: [{ item_id: hv, uom_id: (await db.query(`SELECT base_uom_id AS uom_id FROM item WHERE item_id = $1`, [hv])).rows[0].uom_id, qty: "5", rate: "1500", discount_pct: "0", tax_rate_pct: "18" }],
  });
  assert.equal(order.status, 201, JSON.stringify(order.body));
  const orderId = order.body.sales_order_id ?? order.body.id;

  // 2. The approver signs the order.
  const approved = await call("POST", `/sales-orders/${orderId}/approve`, tokens.approver);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const status = (await db.query(`SELECT status FROM sales_order WHERE sales_order_id = $1`, [orderId])).rows[0].status;
  assert.equal(status, "APPROVED");

  // 3. Dispatch from the finished goods store: the challan and the sales invoice are created together.
  const line = (await db.query(`SELECT sales_order_line_id FROM sales_order_line WHERE sales_order_id = $1`, [orderId])).rows[0].sales_order_line_id;
  const today = (await db.query(`SELECT CURRENT_DATE::text AS d`)).rows[0].d as string;
  const dispatch = await call("POST", `/sales-orders/${orderId}/dispatch`, tokens.sales, {
    warehouse_id: fgStore, doc_date: today, lines: [{ sales_order_line_id: line, qty: "5" }],
  });
  assert.equal(dispatch.status, 201, JSON.stringify(dispatch.body));
  assert.equal(dispatch.body.taxable_value, "7500.00");
  assert.equal(dispatch.body.tax_value, "1350.00");
  assert.equal(dispatch.body.net_value, "8850.00");
  assert.equal(dispatch.body.order_status, "COMPLETED");
  invoiceOfFirstOrder = dispatch.body.invoice_number;

  // 4. The invoice is in the list, with the order number, and the same net value.
  const invoices = await call("GET", "/sales-invoices", tokens.approver);
  const inv = invoices.body.find((x: { doc_number: string }) => x.doc_number === dispatch.body.invoice_number);
  assert.ok(inv, "invoice listed");
  assert.equal(inv.order_number, order.body.doc_number);

  // 5. Stock: 29 valves in the store (20 opening + 9 made), 5 sent out, 24 left.
  const bal = (await db.query(`SELECT on_hand_qty::text FROM stock_balance WHERE warehouse_id = $1 AND item_id = $2`, [fgStore, hv])).rows[0];
  assert.equal(bal.on_hand_qty, "24.000");
});

test("the other-state customer gets IGST, not CGST and SGST", async () => {
  const uom = (await db.query(`SELECT base_uom_id AS uom_id FROM item WHERE item_id = $1`, [gb])).rows[0].uom_id;
  const order = await call("POST", "/sales-orders", tokens.sales, { customer_po_no: "TEST-PO-1", 
    customer_id: blr, plant_id: plantId, fy_id: fyId, doc_date: "2026-12-16", delivery_state_code: "29",
    lines: [{ item_id: gb, uom_id: uom, qty: "2", rate: "2500", discount_pct: "0", tax_rate_pct: "18" }],
  });
  assert.equal(order.status, 201, JSON.stringify(order.body));
  const orderId = order.body.sales_order_id ?? order.body.id;
  await call("POST", `/sales-orders/${orderId}/approve`, tokens.approver);
  const line = (await db.query(`SELECT sales_order_line_id FROM sales_order_line WHERE sales_order_id = $1`, [orderId])).rows[0].sales_order_line_id;
  const today = (await db.query(`SELECT CURRENT_DATE::text AS d`)).rows[0].d as string;
  const dispatch = await call("POST", `/sales-orders/${orderId}/dispatch`, tokens.sales, {
    warehouse_id: fgStore, doc_date: today, lines: [{ sales_order_line_id: line, qty: "2" }],
  });
  assert.equal(dispatch.status, 201, JSON.stringify(dispatch.body));
  assert.equal(dispatch.body.taxable_value, "5000.00");
  assert.equal(dispatch.body.net_value, "5900.00");
  const inv = (await db.query(`SELECT cgst, sgst, igst FROM sales_invoice WHERE company_id = $1 AND doc_number = $2`, [companyId, dispatch.body.invoice_number])).rows[0];
  assert.equal(Number(inv.cgst), 0);
  assert.equal(Number(inv.sgst), 0);
  assert.equal(Number(inv.igst), 900);
  // And the same-state customer gets CGST and SGST, each half of the tax.
  const sameState = (await db.query(`SELECT cgst, sgst, igst FROM sales_invoice WHERE company_id = $1 AND doc_number = $2`, [companyId, invoiceOfFirstOrder])).rows[0];
  assert.equal(Number(sameState.cgst), 675);
  assert.equal(Number(sameState.sgst), 675);
  assert.equal(Number(sameState.igst), 0);
});
