// Stage 2B and the Stage 2 exit: sales order detail, short-close, receipts and outstanding, the invoice
// preview agreeing with the order, and goods receipts against an approved purchase order. Real PostgreSQL and HTTP.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "stage2b-password-123";

let db: pg.Pool;
let server: Server;
let base: string;
let companyId: string;
let plantId: string;
let fyId: string;
let customerId: string;
let supplierId: string;
let otherSupplierId: string;
let rawWarehouseId: string;
let itemId: string;
let uomId: string;
let salesToken: string;
let soApproverToken: string;
let makerToken: string;
let poApproverToken: string;
let orderId: string;
let poId: string;
let draftPoId: string;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  if (method === "POST" || method === "PATCH") headers["idempotency-key"] = randomUUID();
  const res = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 5 });
  const company = `S2B-${randomUUID().slice(0, 8)}`;
  companyId = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Stage 2B Co','33') RETURNING company_id`, [company])).rows[0].company_id as string;
  plantId = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
  fyId = (await db.query(`INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES ($1,'2026-27','2020-04-01','2035-03-31') RETURNING fy_id`, [companyId])).rows[0].fy_id as string;
  // Credit limit 0 means no limit, so the order approval is not blocked by the credit check here.
  customerId = (await db.query(
    `INSERT INTO customer (company_id, code, name, state_code, credit_limit) VALUES ($1,'DEV-PP','Buyer','33',0) RETURNING customer_id`, [companyId])).rows[0].customer_id as string;
  supplierId = (await db.query(`INSERT INTO supplier (company_id, code, name, state_code) VALUES ($1,'V0001','AVR Test','33') RETURNING supplier_id`, [companyId])).rows[0].supplier_id as string;
  otherSupplierId = (await db.query(`INSERT INTO supplier (company_id, code, name, state_code) VALUES ($1,'V0002','Other Test','33') RETURNING supplier_id`, [companyId])).rows[0].supplier_id as string;
  rawWarehouseId = (await db.query(`INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1,$2,'RM1','RAW','Raw') RETURNING warehouse_id`, [companyId, plantId])).rows[0].warehouse_id as string;
  const cat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  uomId = (await db.query(`INSERT INTO uom (company_id, code) VALUES ($1,'NOS') RETURNING uom_id`, [companyId])).rows[0].uom_id as string;
  itemId = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id, hsn_code) VALUES ($1,'DEV-186004','Test item',$2,$3,'7326') RETURNING item_id`, [companyId, cat, uomId])).rows[0].item_id as string;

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
  const sales = await mkRole("SALES", ["SALES_ORDER.VIEW", "SALES_ORDER.CREATE", "RECEIPT.VIEW", "RECEIPT.CREATE"]);
  const soApprover = await mkRole("SO_APPROVER", ["SALES_ORDER.VIEW", "SALES_ORDER.APPROVE", "RECEIPT.VIEW"]);
  const maker = await mkRole("BUYER", ["PURCHASE_ORDER.VIEW", "PURCHASE_ORDER.CREATE", "PURCHASE_ORDER.EDIT", "GOODS_RECEIPT.VIEW", "GOODS_RECEIPT.CREATE"]);
  const poApprover = await mkRole("PO_APPROVER", ["PURCHASE_ORDER.VIEW", "PURCHASE_ORDER.APPROVE", "GOODS_RECEIPT.VIEW", "GOODS_RECEIPT.CREATE"]);
  await mkUser("sales", sales);
  const soApproverId = await mkUser("so-approver", soApprover);
  void soApproverId;
  await mkUser("maker", maker);
  const poApproverId = await mkUser("po-approver", poApprover);
  // The purchase order approval right is granted in the approval matrix, not by role alone.
  await db.query(`INSERT INTO approval_grant (company_id, user_id, approval_type) VALUES ($1,$2,'PURCHASE_ORDER')`, [companyId, poApproverId]);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const login = async (u: string) => (await call("POST", "/auth/login", undefined, { company, username: u, password: PASSWORD })).body.token as string;
  salesToken = await login("sales");
  soApproverToken = await login("so-approver");
  makerToken = await login("maker");
  poApproverToken = await login("po-approver");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

const orderBody = () => ({
  customer_po_no: "TEST-PO-1", customer_id: customerId, plant_id: plantId, fy_id: fyId, doc_date: "2026-12-12", order_type: "REGULAR",
  lines: [{ item_id: itemId, uom_id: uomId, qty: "10", rate: "100", discount_pct: "0", tax_rate_pct: "18" }],
});

test("order detail returns the header, lines and the next step", async () => {
  const created = await call("POST", "/sales-orders", salesToken, orderBody());
  assert.equal(created.status, 201, JSON.stringify(created.body));
  orderId = created.body.sales_order_id;
  const r = await call("GET", `/sales-orders/${orderId}`, salesToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, "DRAFT");
  assert.equal(r.body.total_value, "1180.00");
  assert.equal(r.body.lines.length, 1);
  assert.equal(r.body.lines[0].item_code, "DEV-186004");
  assert.equal(r.body.lines[0].ordered_qty, "10.000");
  assert.match(r.body.next_step, /Approve/);
  const missing = await call("GET", `/sales-orders/${randomUUID()}`, salesToken);
  assert.equal(missing.status, 404);
});

test("a draft order cannot be short-closed, and the reason is required once it is approved", async () => {
  const draft = await call("POST", `/sales-orders/${orderId}/short-close`, soApproverToken, { reason: "not needed" });
  assert.equal(draft.status, 400);
  assert.equal(draft.body.code, "BUSINESS_RULE");

  const approved = await call("POST", `/sales-orders/${orderId}/approve`, soApproverToken, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.status, "APPROVED");

  const noReason = await call("POST", `/sales-orders/${orderId}/short-close`, soApproverToken, { reason: " " });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, "VALIDATION");

  const closed = await call("POST", `/sales-orders/${orderId}/short-close`, soApproverToken, { reason: "Customer cut the quantity" });
  assert.equal(closed.status, 200, JSON.stringify(closed.body));
  assert.equal(closed.body.status, "CLOSED");
  assert.equal(closed.body.short_close_reason, "Customer cut the quantity");

  const again = await call("POST", `/sales-orders/${orderId}/short-close`, soApproverToken, { reason: "again" });
  assert.equal(again.status, 400, "a closed order cannot be closed again");
});

test("the order, its detail and the invoice preview all carry the same total", async () => {
  const list = await call("GET", "/sales-orders", salesToken);
  const row = list.body.find((o: { sales_order_id: string }) => o.sales_order_id === orderId);
  const detail = await call("GET", `/sales-orders/${orderId}`, salesToken);
  const preview = await call("GET", `/sales-orders/${orderId}/invoice-preview`, salesToken);
  assert.equal(row.total_value, "1180.00");
  assert.equal(detail.body.total_value, "1180.00");
  assert.equal(preview.body.taxable_value, "1000.00");
  assert.equal(preview.body.net_value, "1180.00", "the preview net equals the order total");
  assert.equal(preview.body.igst, "0.00", "same state, so CGST and SGST apply");
});

test("a receipt is listed and the outstanding view shows it as an advance until invoices are posted", async () => {
  const r = await call("POST", "/sales-receipts", salesToken, { customer_id: customerId, plant_id: plantId, fy_id: fyId, doc_date: "2026-12-13", amount: "500.00" });
  assert.equal(r.status, 201, JSON.stringify(r.body));

  const list = await call("GET", "/sales-receipts", salesToken);
  assert.equal(list.status, 200);
  const found = list.body.find((x: { doc_number: string }) => x.doc_number === r.body.doc_number);
  assert.ok(found, "the receipt is in the list");
  assert.equal(found.amount, "500.00");
  assert.equal(found.customer_code, "DEV-PP");

  const out = await call("GET", "/customers/outstanding", salesToken);
  assert.equal(out.status, 200, JSON.stringify(out.body));
  const cust = out.body.find((c: { customer_id: string }) => c.customer_id === customerId);
  assert.equal(cust.invoiced, "0.00");
  assert.equal(cust.received, "500.00");
  assert.equal(cust.balance, "-500.00");
  assert.equal(cust.is_advance, true);
});

test("a goods receipt against an approved purchase order is refused until the order is approved", async () => {
  const po = await call("POST", "/purchase-orders", makerToken, {
    supplier_id: supplierId, plant_id: plantId, doc_date: "2026-12-12",
    lines: [{ item_id: itemId, uom_id: uomId, qty: "100", rate: "10" }],
  });
  assert.equal(po.status, 201, JSON.stringify(po.body));
  draftPoId = po.body.purchase_order_id;

  const early = await call("POST", "/goods-receipts", makerToken, receiptBody(supplierId, "10", draftPoId));
  assert.equal(early.status, 400);
  assert.equal(early.body.code, "BUSINESS_RULE");
  assert.match(early.body.message, /only an approved order/);
});

test("the purchase order is approved, and receipts draw down its open quantity", async () => {
  const po = await call("POST", "/purchase-orders", makerToken, {
    supplier_id: supplierId, plant_id: plantId, doc_date: "2026-12-12",
    lines: [{ item_id: itemId, uom_id: uomId, qty: "100", rate: "10" }],
  });
  poId = po.body.purchase_order_id;
  assert.equal((await call("POST", `/purchase-orders/${poId}/submit`, makerToken, {})).status, 200);
  const approved = await call("POST", `/purchase-orders/${poId}/approve`, poApproverToken, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));

  const first = await call("POST", "/goods-receipts", makerToken, receiptBody(supplierId, "60", poId));
  assert.equal(first.status, 201, JSON.stringify(first.body));

  const detail = await call("GET", `/purchase-orders/${poId}`, makerToken);
  assert.equal(detail.body.lines[0].qty, "100.000");
  assert.equal(detail.body.lines[0].received_qty, "60.000");
  assert.equal(detail.body.receipts.length, 1);
  assert.equal(detail.body.receipts[0].doc_number, first.body.doc_number);

  // Only 40 is left, so 50 is refused, and the message says what can still be received.
  const over = await call("POST", "/goods-receipts", makerToken, receiptBody(supplierId, "50", poId));
  assert.equal(over.status, 400);
  assert.equal(over.body.code, "BUSINESS_RULE");
  assert.match(over.body.message, /only 40\.000 of DEV-186004 can still be received/);

  // The remaining 40 is accepted, and the order is then fully received.
  const rest = await call("POST", "/goods-receipts", makerToken, receiptBody(supplierId, "40", poId));
  assert.equal(rest.status, 201, JSON.stringify(rest.body));
  const full = await call("GET", `/purchase-orders/${poId}`, makerToken);
  assert.equal(full.body.lines[0].received_qty, "100.000");
  assert.equal(full.body.receipts.length, 2);
});

test("a receipt against an order from another supplier is refused", async () => {
  const r = await call("POST", "/goods-receipts", makerToken, receiptBody(otherSupplierId, "1", poId));
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "BUSINESS_RULE");
  assert.match(r.body.message, /different supplier/);
});

test("the receipt header agrees with its lines and the ordered quantity", async () => {
  const receipts = await db.query(
    `SELECT g.goods_receipt_id, g.total_value::text AS total, COALESCE(SUM(gl.line_value), 0)::text AS lines_total
       FROM goods_receipt g JOIN goods_receipt_line gl ON gl.goods_receipt_id = g.goods_receipt_id
      WHERE g.purchase_order_id = $1 GROUP BY g.goods_receipt_id, g.total_value`, [poId],
  );
  assert.equal(receipts.rows.length, 2);
  for (const r of receipts.rows) assert.equal(r.total, r.lines_total, "header total equals the lines");
  const stock = (await db.query(
    `SELECT COALESCE(SUM(qty), 0)::text AS q FROM goods_receipt_line gl JOIN goods_receipt g ON g.goods_receipt_id = gl.goods_receipt_id
      WHERE g.purchase_order_id = $1`, [poId],
  )).rows[0].q;
  assert.equal(Number(stock), 100, "the receipts add up to the ordered quantity");
});

function receiptBody(supplier: string, qty: string, purchaseOrder: string) {
  return {
    supplier_id: supplier, warehouse_id: rawWarehouseId, doc_date: "2026-12-14",
    lines: [{ item_id: itemId, qty, unit_rate: "10" }],
    purchase_order_id: purchaseOrder,
  };
}
