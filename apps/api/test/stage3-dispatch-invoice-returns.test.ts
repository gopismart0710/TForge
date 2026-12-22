// Stage 3: dispatch with the invoice posted on dispatch, stock and ledger agreement, the posted-invoice lock,
// stock shortage refusal, short-closed orders, and sales returns with credit notes. Real PostgreSQL and HTTP.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "stage3-password-123";

let db: pg.Pool;
let server: Server;
let base: string;
let companyId: string;
let plantId: string;
let fyId: string;
let customerId: string;
let itemId: string;
let uomId: string;
let fgWarehouseId: string;
let salesToken: string;
let approverToken: string;
let dispatchToken: string;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  if (method === "POST" || method === "PATCH") headers["idempotency-key"] = randomUUID();
  const res = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

/** A sales order for 10 units at 100 with 18% GST (1,000 taxable, 180 GST, 1,180 total), approved by another user. */
async function approvedOrder(qty = "10"): Promise<{ id: string; lineId: string; number: string }> {
  const r = await call("POST", "/sales-orders", salesToken, { customer_po_no: "TEST-PO-1", 
    customer_id: customerId, plant_id: plantId, fy_id: fyId, doc_date: "2026-12-12", order_type: "REGULAR",
    lines: [{ item_id: itemId, uom_id: uomId, qty, rate: "100", discount_pct: "0", tax_rate_pct: "18" }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const a = await call("POST", `/sales-orders/${r.body.sales_order_id}/approve`, approverToken, {});
  assert.equal(a.status, 200, JSON.stringify(a.body));
  return { id: r.body.sales_order_id, lineId: await lineOf(r.body.sales_order_id), number: r.body.doc_number };
}

async function lineOf(orderId: string): Promise<string> {
  return (await db.query(`SELECT sales_order_line_id FROM sales_order_line WHERE sales_order_id = $1`, [orderId])).rows[0].sales_order_line_id as string;
}

const dispatch = (orderId: string, lineId: string, qty: string, token = dispatchToken, date = "2026-12-13") =>
  call("POST", `/sales-orders/${orderId}/dispatch`, token, {
    warehouse_id: fgWarehouseId, doc_date: date, lines: [{ sales_order_line_id: lineId, qty }],
  });

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 5 });
  const company = `S3-${randomUUID().slice(0, 8)}`;
  companyId = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Stage 3 Co','33') RETURNING company_id`, [company])).rows[0].company_id as string;
  plantId = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
  fyId = (await db.query(`INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES ($1,'2026-27','2020-04-01','2035-03-31') RETURNING fy_id`, [companyId])).rows[0].fy_id as string;
  customerId = (await db.query(`INSERT INTO customer (company_id, code, name, state_code, credit_limit) VALUES ($1,'DEV-PP','Buyer','33',0) RETURNING customer_id`, [companyId])).rows[0].customer_id as string;
  const cat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'FG','Finished','FINISHED') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  uomId = (await db.query(`INSERT INTO uom (company_id, code) VALUES ($1,'NOS') RETURNING uom_id`, [companyId])).rows[0].uom_id as string;
  itemId = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id, hsn_code) VALUES ($1,'DEV-951183A','Test FG',$2,$3,'8714') RETURNING item_id`, [companyId, cat, uomId])).rows[0].item_id as string;
  fgWarehouseId = (await db.query(`INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1,$2,'FG1','FINISHED','Finished goods') RETURNING warehouse_id`, [companyId, plantId])).rows[0].warehouse_id as string;

  // Opening finished goods: 20 units at 60 each, posted through the stock function like any receipt.
  await db.query(
    `SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_FG',20,'OPENING',gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),60,NULL,false,NULL)`,
    [companyId, plantId, fgWarehouseId, itemId],
  );

  const hash = await hashPassword(PASSWORD);
  const mkRole = async (code: string, perms: string[]) => {
    const r = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,$2,$2) RETURNING role_id`, [companyId, code])).rows[0].role_id as string;
    await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = ANY($2)`, [r, perms]);
    return r;
  };
  const mkUser = async (name: string, roleId: string) => {
    const id = (await db.query(`INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [companyId, name, hash])).rows[0].user_id as string;
    await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [id, roleId, plantId]);
    return id;
  };
  const sales = await mkRole("SALES", ["SALES_ORDER.CREATE", "SALES_ORDER.VIEW", "RECEIPT.CREATE", "RECEIPT.VIEW"]);
  const approver = await mkRole("SO_APPROVER", ["SALES_ORDER.VIEW", "SALES_ORDER.APPROVE"]);
  const dispatcher = await mkRole("DISPATCHER", [
    "SALES_ORDER.VIEW", "DISPATCH.VIEW", "DISPATCH.CREATE", "INVOICE.VIEW", "SALES_RETURN.CREATE", "RECEIPT.VIEW", "RECEIPT.CREATE",
  ]);
  await mkUser("sales", sales);
  await mkUser("approver", approver);
  await mkUser("dispatcher", dispatcher);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const login = async (u: string) => (await call("POST", "/auth/login", undefined, { company, username: u, password: PASSWORD })).body.token as string;
  salesToken = await login("sales");
  approverToken = await login("approver");
  dispatchToken = await login("dispatcher");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

const stockOnHand = async () => Number((await db.query(
  `SELECT on_hand_qty::text AS q FROM stock_balance WHERE company_id = $1 AND warehouse_id = $2 AND item_id = $3`,
  [companyId, fgWarehouseId, itemId],
)).rows[0].q);

let orderA: { id: string; lineId: string; number: string };
let invoiceA: string;

test("a partial dispatch issues stock, posts the invoice and moves the order to partly complete", async () => {
  orderA = await approvedOrder("10");
  const r = await dispatch(orderA.id, orderA.lineId, "4");
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.taxable_value, "400.00");
  assert.equal(r.body.tax_value, "72.00");
  assert.equal(r.body.net_value, "472.00");
  assert.equal(r.body.order_status, "PARTIALLY_COMPLETED");
  assert.match(r.body.invoice_number, /SI/);
  invoiceA = r.body.sales_invoice_id;

  assert.equal(await stockOnHand(), 16, "20 opening less 4 dispatched");
  const challan = (await db.query(`SELECT total_cost::text AS c FROM delivery_challan WHERE delivery_challan_id = $1`, [r.body.delivery_challan_id])).rows[0];
  assert.equal(challan.c, "240.00", "the challan carries the stock cost of 4 at 60");
  const inv = (await db.query(`SELECT status, cgst::text, sgst::text, igst::text, place_of_supply FROM sales_invoice WHERE sales_invoice_id = $1`, [invoiceA])).rows[0];
  assert.equal(inv.status, "POSTED");
  assert.equal(inv.cgst, "36.00");
  assert.equal(inv.sgst, "36.00");
  assert.equal(inv.igst, "0.00", "same state, so no IGST");
  const order = await call("GET", `/sales-orders/${orderA.id}`, salesToken);
  assert.equal(order.body.status, "PARTIALLY_COMPLETED");
  assert.equal(order.body.lines[0].dispatched_qty, "4.000");
  assert.equal(order.body.lines[0].invoiced_qty, "4.000");
});

test("a dispatch beyond what is open on the order is refused and nothing moves", async () => {
  const before0 = await stockOnHand();
  const r = await dispatch(orderA.id, orderA.lineId, "7");
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "BUSINESS_RULE");
  assert.match(r.body.message, /only 6\.000 of DEV-951183A can still be dispatched/);
  assert.equal(await stockOnHand(), before0, "stock unchanged after a refused dispatch");
});

test("the rest of the order dispatches in full, and the invoices add up to the order", async () => {
  const r = await dispatch(orderA.id, orderA.lineId, "6");
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.order_status, "COMPLETED");
  assert.equal(r.body.net_value, "708.00");
  const order = await call("GET", `/sales-orders/${orderA.id}`, salesToken);
  const preview = await call("GET", `/sales-orders/${orderA.id}/invoice-preview`, salesToken);
  const invoices = (await db.query(
    `SELECT SUM(taxable_value)::text AS t, SUM(tax_value)::text AS x, SUM(net_value)::text AS n FROM sales_invoice WHERE sales_order_id = $1`,
    [orderA.id],
  )).rows[0];
  assert.equal(invoices.t, preview.body.taxable_value, "invoices taxable equals the order preview");
  assert.equal(invoices.x, preview.body.tax_value, "invoices GST equals the order preview");
  assert.equal(invoices.n, order.body.total_value, "invoices total equals the order total");
  assert.equal(invoices.n, "1180.00");
});

test("a posted invoice cannot be changed or removed, even directly in the database", async () => {
  await assert.rejects(db.query(`UPDATE sales_invoice SET net_value = 1, taxable_value = 1, tax_value = 0 WHERE sales_invoice_id = $1`, [invoiceA]));
  await assert.rejects(db.query(`DELETE FROM sales_invoice WHERE sales_invoice_id = $1`, [invoiceA]));
  await assert.rejects(db.query(`UPDATE sales_invoice_line SET qty = 1 WHERE sales_invoice_id = $1`, [invoiceA]));
});

test("stock never goes negative: a dispatch larger than the store is refused", async () => {
  const b = await approvedOrder("15");
  const onHand = await stockOnHand();
  const r = await dispatch(b.id, b.lineId, String(onHand + 1));
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "R2_STOCK_SHORT");
  const challans = (await db.query(`SELECT COUNT(*)::int AS n FROM delivery_challan WHERE sales_order_id = $1`, [b.id])).rows[0].n;
  assert.equal(challans, 0, "no challan is left behind by the refused dispatch");
  const ok = await dispatch(b.id, b.lineId, String(onHand));
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.equal(await stockOnHand(), 0);
});

test("a short-closed order cannot be dispatched", async () => {
  const c = await approvedOrder("3");
  const close = await call("POST", `/sales-orders/${c.id}/short-close`, approverToken, { reason: "Customer cancelled" });
  assert.equal(close.status, 200, JSON.stringify(close.body));
  const r = await dispatch(c.id, c.lineId, "1");
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "BUSINESS_RULE");
});

test("a sales return puts stock back and reduces the customer balance by the credit note", async () => {
  const receipt = await call("POST", "/sales-receipts", salesToken, {
    customer_id: customerId, plant_id: plantId, fy_id: fyId, doc_date: "2026-12-13", amount: "300.00",
  });
  assert.equal(receipt.status, 201);

  const invoiceLine = (await db.query(`SELECT sales_invoice_line_id FROM sales_invoice_line WHERE sales_invoice_id = $1`, [invoiceA])).rows[0].sales_invoice_line_id as string;
  const before0 = await stockOnHand();
  const r = await call("POST", `/sales-invoices/${invoiceA}/returns`, dispatchToken, {
    warehouse_id: fgWarehouseId, doc_date: "2026-12-13", lines: [{ sales_invoice_line_id: invoiceLine, qty: "2" }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.taxable_value, "200.00");
  assert.equal(r.body.tax_value, "36.00");
  assert.equal(r.body.net_value, "236.00");
  assert.equal(await stockOnHand(), before0 + 2, "2 units back into the finished store");

  const out = await call("GET", "/customers/outstanding", salesToken);
  const cust = out.body.find((c: { customer_id: string }) => c.customer_id === customerId);
  // Invoices 472 + 708 (order A) + 1,180 (order B, the 10 units left in stock). Order C was short-closed, so nothing for it.
  assert.equal(cust.invoiced, "2360.00");
  assert.equal(cust.received, "300.00");
  assert.equal(cust.returned, "236.00");
  assert.equal(cust.balance, "1824.00");
});

test("returns are capped at what is still open on the invoice line, and a full return reverses the invoice exactly", async () => {
  const invoiceLine = (await db.query(`SELECT sales_invoice_line_id FROM sales_invoice_line WHERE sales_invoice_id = $1`, [invoiceA])).rows[0].sales_invoice_line_id as string;
  const over = await call("POST", `/sales-invoices/${invoiceA}/returns`, dispatchToken, {
    warehouse_id: fgWarehouseId, doc_date: "2026-12-13", lines: [{ sales_invoice_line_id: invoiceLine, qty: "3" }],
  });
  assert.equal(over.status, 400);
  assert.equal(over.body.code, "BUSINESS_RULE");
  assert.match(over.body.message, /only 2\.000 of DEV-951183A can still be returned/);

  const rest = await call("POST", `/sales-invoices/${invoiceA}/returns`, dispatchToken, {
    warehouse_id: fgWarehouseId, doc_date: "2026-12-13", lines: [{ sales_invoice_line_id: invoiceLine, qty: "2" }],
  });
  assert.equal(rest.status, 201, JSON.stringify(rest.body));
  const detail = await call("GET", `/sales-invoices/${invoiceA}`, dispatchToken);
  assert.equal(detail.body.lines[0].returned_qty, "4.000");
  const returnedTotal = (await db.query(`SELECT SUM(net_value)::text AS n FROM sales_return WHERE sales_invoice_id = $1`, [invoiceA])).rows[0].n;
  assert.equal(returnedTotal, detail.body.net_value, "the returns together equal the invoice in full");
});

test("stock and the ledger agree after every movement", async () => {
  const bal = (await db.query(
    `SELECT on_hand_qty::text AS q FROM stock_balance WHERE company_id = $1 AND warehouse_id = $2 AND item_id = $3`,
    [companyId, fgWarehouseId, itemId],
  )).rows[0].q;
  const ledger = (await db.query(
    `SELECT (COALESCE(SUM(qty_in),0) - COALESCE(SUM(qty_out),0))::text AS q FROM stock_ledger
      WHERE company_id = $1 AND warehouse_id = $2 AND item_id = $3`,
    [companyId, fgWarehouseId, itemId],
  )).rows[0].q;
  assert.equal(Number(bal), Number(ledger), "stock balance equals the sum of the ledger");
  const challans = (await db.query(
    `SELECT COALESCE(SUM(cost_value), 0)::text AS v FROM delivery_challan_line dl JOIN delivery_challan dc ON dc.delivery_challan_id = dl.delivery_challan_id WHERE dc.company_id = $1`,
    [companyId],
  )).rows[0].v;
  const outValue = (await db.query(
    `SELECT COALESCE(SUM(value_amount), 0)::text AS v FROM stock_ledger WHERE company_id = $1 AND source_doc_type = 'DELIVERY_CHALLAN'`,
    [companyId],
  )).rows[0].v;
  assert.equal(challans, outValue, "every challan line is a stock issue at the same value");
});

test("a dispatch records packing, freight and the lot number on the challan and invoice", async () => {
  const o = await approvedOrder("2");
  const r = await call("POST", `/sales-orders/${o.id}/dispatch`, dispatchToken, {
    warehouse_id: fgWarehouseId, doc_date: "2026-12-13", packages_count: 3, package_type: "CRATE", freight_amount: "150.50",
    lines: [{ sales_order_line_id: o.lineId, qty: "2", lot_no: " LOT-778 " }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const challan = (await db.query(`SELECT packages_count, package_type, freight_amount::text AS f FROM delivery_challan WHERE delivery_challan_id = $1`, [r.body.delivery_challan_id])).rows[0];
  assert.equal(challan.packages_count, 3);
  assert.equal(challan.package_type, "CRATE");
  assert.equal(challan.f, "150.50");
  const line = (await db.query(`SELECT lot_no FROM delivery_challan_line WHERE delivery_challan_id = $1`, [r.body.delivery_challan_id])).rows[0];
  assert.equal(line.lot_no, "LOT-778", "the lot number is trimmed and kept");
  const inv = (await db.query(`SELECT packages_count, package_type, freight_amount::text AS f FROM sales_invoice WHERE sales_invoice_id = $1`, [r.body.sales_invoice_id])).rows[0];
  assert.equal(inv.packages_count, 3);
  assert.equal(inv.f, "150.50");
});

test("a dispatched order lists its challan and invoice, and both print with the company header", async () => {
  const o = await approvedOrder("2");
  const r = await call("POST", `/sales-orders/${o.id}/dispatch`, dispatchToken, {
    warehouse_id: fgWarehouseId, doc_date: "2026-12-13", lines: [{ sales_order_line_id: o.lineId, qty: "1" }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const docs = await call("GET", `/sales-orders/${o.id}/dispatch-documents`, salesToken);
  assert.equal(docs.status, 200, JSON.stringify(docs.body));
  assert.ok(docs.body.challans.some((c: { id: string }) => c.id === r.body.delivery_challan_id), "challan is listed");
  assert.ok(docs.body.invoices.some((i: { id: string }) => i.id === r.body.sales_invoice_id), "invoice is listed");
  const ch = await call("GET", `/delivery-challans/${r.body.delivery_challan_id}`, dispatchToken);
  assert.equal(ch.status, 200, JSON.stringify(ch.body));
  assert.ok(ch.body.company_name, "challan carries the company name");
  assert.ok(ch.body.plant_name, "challan carries the plant name");
  const inv = await call("GET", `/sales-invoices/${r.body.sales_invoice_id}`, dispatchToken);
  assert.equal(inv.status, 200, JSON.stringify(inv.body));
  assert.ok(inv.body.company_name && inv.body.plant_name, "invoice carries the company and plant header");
  assert.ok("freight_amount" in inv.body && "packages_count" in inv.body, "invoice carries freight and packing");
  const list = await call("GET", "/delivery-challans", dispatchToken);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.ok(list.body.some((c: { delivery_challan_id: string }) => c.delivery_challan_id === r.body.delivery_challan_id), "challan is on the delivery list");
});

test("an unknown package type or a bad freight amount is refused before anything is posted", async () => {
  const o = await approvedOrder("2");
  const bad = await call("POST", `/sales-orders/${o.id}/dispatch`, dispatchToken, {
    warehouse_id: fgWarehouseId, doc_date: "2026-12-13", package_type: "PALLET",
    lines: [{ sales_order_line_id: o.lineId, qty: "2" }],
  });
  assert.equal(bad.status, 400);
  const badFreight = await call("POST", `/sales-orders/${o.id}/dispatch`, dispatchToken, {
    warehouse_id: fgWarehouseId, doc_date: "2026-12-13", freight_amount: "12.345",
    lines: [{ sales_order_line_id: o.lineId, qty: "2" }],
  });
  assert.equal(badFreight.status, 400);
});

test("the Tally export includes the posted sales invoices, and no voucher fails to balance", async () => {
  const r = await call("POST", "/tally/export", dispatchToken, { from: "2026-12-01", to: "2026-12-31" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.vouchers >= 1, "at least the posted invoices");
  assert.deepEqual(r.body.skipped, []);
  assert.match(r.body.xml, /<VOUCHERTYPENAME>Sales<\/VOUCHERTYPENAME>/);
  assert.match(r.body.xml, /<LEDGERNAME>Sales<\/LEDGERNAME>/);
});

test("freight and packing come from the service items at their current rate, not from what is typed", async () => {
  const svcCat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'SVC','Services','SERVICE') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  const freightId = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id, standard_rate) VALUES ($1,'FREIGHT','Freight',$2,$3,150.00) RETURNING item_id`, [companyId, svcCat, uomId])).rows[0].item_id as string;
  const packId = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id, standard_rate) VALUES ($1,'PACKING','Packing',$2,$3,25.50) RETURNING item_id`, [companyId, svcCat, uomId])).rows[0].item_id as string;
  const o = await approvedOrder("1");
  const r = await call("POST", `/sales-orders/${o.id}/dispatch`, dispatchToken, {
    warehouse_id: fgWarehouseId, doc_date: "2026-12-13", packages_count: 3, package_type: "CRATE", freight_amount: "999.00",
    freight_item_id: freightId, packing_item_id: packId,
    lines: [{ sales_order_line_id: o.lineId, qty: "1" }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const challan = (await db.query(`SELECT freight_amount::text AS f, packing_amount::text AS p FROM delivery_challan WHERE delivery_challan_id = $1`, [r.body.delivery_challan_id])).rows[0];
  assert.equal(challan.f, "150.00", "freight is the freight item's rate");
  assert.equal(challan.p, "76.50", "packing is 3 crates at 25.50");
  const inv = (await db.query(`SELECT freight_amount::text AS f, packing_amount::text AS p FROM sales_invoice WHERE sales_invoice_id = $1`, [r.body.sales_invoice_id])).rows[0];
  assert.equal(inv.f, "150.00");
  assert.equal(inv.p, "76.50");
});

test("a packing item with no standard rate, or an item that is not a service, is refused before anything posts", async () => {
  const svcCat = (await db.query(`SELECT category_id FROM item_category WHERE company_id = $1 AND item_class = 'SERVICE'`, [companyId])).rows[0].category_id as string;
  const noRate = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,'PACK-NORATE','No rate',$2,$3) RETURNING item_id`, [companyId, svcCat, uomId])).rows[0].item_id as string;
  const o = await approvedOrder("1");
  const noRateRes = await call("POST", `/sales-orders/${o.id}/dispatch`, dispatchToken, {
    warehouse_id: fgWarehouseId, doc_date: "2026-12-13", packages_count: 1, packing_item_id: noRate,
    lines: [{ sales_order_line_id: o.lineId, qty: "1" }],
  });
  assert.equal(noRateRes.status, 400, JSON.stringify(noRateRes.body));
  const fgRes = await call("POST", `/sales-orders/${o.id}/dispatch`, dispatchToken, {
    warehouse_id: fgWarehouseId, doc_date: "2026-12-13", freight_item_id: itemId,
    lines: [{ sales_order_line_id: o.lineId, qty: "1" }],
  });
  assert.equal(fgRes.status, 400, JSON.stringify(fgRes.body));
});
