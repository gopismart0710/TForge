// Stage 2A: purchase orders (draft, submit, approve by another person with the matrix right, send back, cancel)
// and the receipt controls (no future date, no repeated supplier invoice, rate-change confirmation). Real PostgreSQL and HTTP.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "purchase-order-password-123";

let db: pg.Pool;
let server: Server;
let base: string;
let company: string;
let companyId: string;
let plantId: string;
let fyId: string;
let supplierId: string;
let rawId: string;
let itemId: string;
let uomId: string;
let makerId: string;
let approverId: string;
let makerToken: string;
let approverToken: string;
let noRightToken: string;

async function call(method: string, path: string, tok?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (tok) headers.authorization = `Bearer ${tok}`;
  if (method === "POST" || method === "PATCH") headers["idempotency-key"] = randomUUID();
  const res = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const lines = [{ item_id: "", uom_id: "", qty: "100", rate: "10" }];
const poBody = () => ({ supplier_id: supplierId, plant_id: plantId, doc_date: "2026-12-14", lines: [{ ...lines[0], item_id: itemId, uom_id: uomId }] });

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 5 });
  company = `PO-${randomUUID().slice(0, 8)}`;
  companyId = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'PO Co','33') RETURNING company_id`, [company])).rows[0].company_id as string;
  plantId = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
  // A wide financial year so the tests never fall outside it.
  fyId = (await db.query(`INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES ($1,'2026-27','2020-04-01','2035-03-31') RETURNING fy_id`, [companyId])).rows[0].fy_id as string;
  supplierId = (await db.query(`INSERT INTO supplier (company_id, code, name, state_code) VALUES ($1,'V0001','Steel','33') RETURNING supplier_id`, [companyId])).rows[0].supplier_id as string;
  rawId = (await db.query(`INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1,$2,'RM1','RAW','Raw') RETURNING warehouse_id`, [companyId, plantId])).rows[0].warehouse_id as string;
  const cat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  uomId = (await db.query(`INSERT INTO uom (company_id, code) VALUES ($1,'KG') RETURNING uom_id`, [companyId])).rows[0].uom_id as string;
  itemId = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,'RM-PO','Coil',$2,$3) RETURNING item_id`, [companyId, cat, uomId])).rows[0].item_id as string;

  const hash = await hashPassword(PASSWORD);
  const mkRole = async (code: string, perms: string[]) => {
    const r = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,$2,$2) RETURNING role_id`, [companyId, code])).rows[0].role_id as string;
    await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = ANY($2)`, [r, perms]);
    return r;
  };
  const buyer = await mkRole("BUYER", ["PURCHASE_ORDER.VIEW", "PURCHASE_ORDER.CREATE", "PURCHASE_ORDER.EDIT", "GOODS_RECEIPT.VIEW", "GOODS_RECEIPT.CREATE"]);
  const approver = await mkRole("PO_APPROVER", ["PURCHASE_ORDER.VIEW", "PURCHASE_ORDER.APPROVE", "PURCHASE_ORDER.CREATE", "GOODS_RECEIPT.VIEW", "GOODS_RECEIPT.CREATE"]);
  const none = await mkRole("NOBODY", ["PURCHASE_ORDER.VIEW", "PURCHASE_ORDER.APPROVE"]);
  const mkUser = async (name: string, roleId: string) => {
    const id = (await db.query(`INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [companyId, name, hash])).rows[0].user_id as string;
    await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [id, roleId, plantId]);
    return id;
  };
  makerId = await mkUser("maker", buyer);
  approverId = await mkUser("approver", approver);
  await mkUser("nobody", none);
  // Only the approver holds the purchase order approval right in the matrix.
  await db.query(`INSERT INTO approval_grant (company_id, user_id, approval_type) VALUES ($1,$2,'PURCHASE_ORDER')`, [companyId, approverId]);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const login = async (u: string) => (await call("POST", "/auth/login", undefined, { company, username: u, password: PASSWORD })).body.token as string;
  makerToken = await login("maker");
  approverToken = await login("approver");
  noRightToken = await login("nobody");
});

after(async () => {
  server?.close();
  await db?.end();
});

test("a purchase order goes draft, submitted, approved; each step names the next step", async () => {
  const c = await call("POST", "/purchase-orders", makerToken, poBody());
  assert.equal(c.status, 201, JSON.stringify(c.body));
  assert.equal(c.body.status, "DRAFT");
  const id = c.body.purchase_order_id;
  const d = await call("GET", `/purchase-orders/${id}`, makerToken);
  assert.equal(d.body.next_step, "Submit for approval");
  assert.equal(d.body.total_value, "1000.00");
  assert.equal((await call("POST", `/purchase-orders/${id}/submit`, makerToken)).body.status, "SUBMITTED");
  const ok = await call("POST", `/purchase-orders/${id}/approve`, approverToken);
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.status, "APPROVED");
  assert.equal(ok.body.next_step, "Approved. Ready to receive goods against it");
});

test("the creator cannot approve their own order, and a user without the matrix right cannot approve", async () => {
  const c = await call("POST", "/purchase-orders", makerToken, poBody());
  const id = c.body.purchase_order_id;
  await call("POST", `/purchase-orders/${id}/submit`, makerToken);
  const self = await call("POST", `/purchase-orders/${id}/approve`, makerToken);
  assert.equal(self.status, 403, "the maker has no approve permission, so it is refused before the rule");
  const nobody = await call("POST", `/purchase-orders/${id}/approve`, noRightToken);
  assert.equal(nobody.status, 403);
  assert.match(nobody.body.message, /no purchase order approval right/);
  const still = await db.query(`SELECT status FROM purchase_order WHERE purchase_order_id = $1`, [id]);
  assert.equal(still.rows[0].status, "SUBMITTED");
});

test("an approved order cannot be amended or cancelled; a draft can", async () => {
  const c = await call("POST", "/purchase-orders", makerToken, poBody());
  const id = c.body.purchase_order_id;
  const edited = await call("PATCH", `/purchase-orders/${id}`, makerToken, { lines: [{ item_id: itemId, uom_id: uomId, qty: "50", rate: "12" }] });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.total_value, "600.00");
  await call("POST", `/purchase-orders/${id}/submit`, makerToken);
  await call("POST", `/purchase-orders/${id}/approve`, approverToken);
  assert.equal((await call("PATCH", `/purchase-orders/${id}`, makerToken, { lines: [{ item_id: itemId, uom_id: uomId, qty: "1", rate: "1" }] })).status, 400);
  assert.equal((await call("POST", `/purchase-orders/${id}/cancel`, makerToken)).status, 400);
});

test("sending back needs a reason and returns the order to draft; the reason is kept", async () => {
  const c = await call("POST", "/purchase-orders", makerToken, poBody());
  const id = c.body.purchase_order_id;
  await call("POST", `/purchase-orders/${id}/submit`, makerToken);
  assert.equal((await call("POST", `/purchase-orders/${id}/send-back`, approverToken, { note: "  " })).status, 400);
  const back = await call("POST", `/purchase-orders/${id}/send-back`, approverToken, { note: "rate is too high" });
  assert.equal(back.status, 200);
  assert.equal(back.body.status, "DRAFT");
  assert.equal(back.body.last_note, "rate is too high");
});

test("a list of orders shows the next step for each", async () => {
  const r = await call("GET", "/purchase-orders", makerToken);
  assert.equal(r.status, 200);
  assert.ok(r.body.length >= 1);
  assert.ok(r.body.every((o: { next_step: string }) => typeof o.next_step === "string"));
});

test("a receipt is refused for a date in the future, and for an invoice number already received from this supplier", async () => {
  const tomorrow = (await db.query(`SELECT (CURRENT_DATE + 1)::text AS d`)).rows[0].d as string;
  const future = await call("POST", "/goods-receipts", makerToken, {
    supplier_id: supplierId, warehouse_id: rawId, doc_date: tomorrow, documents: [], lines: [{ item_id: itemId, qty: "1", unit_rate: "5" }],
  });
  assert.equal(future.status, 400);
  assert.match(future.body.message, /cannot be in the future/);

  const first = await call("POST", "/goods-receipts", makerToken, {
    supplier_id: supplierId, warehouse_id: rawId, doc_date: "2026-12-14", supplier_invoice_no: "INV-77", documents: [],
    lines: [{ item_id: itemId, qty: "1", unit_rate: "5" }],
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const dup = await call("POST", "/goods-receipts", makerToken, {
    supplier_id: supplierId, warehouse_id: rawId, doc_date: "2026-12-14", supplier_invoice_no: " inv-77 ", documents: [],
    lines: [{ item_id: itemId, qty: "1", unit_rate: "5" }],
  });
  assert.equal(dup.status, 409);
  assert.match(dup.body.message, /already received on/);
});

test("a rate that moves more than the company limit needs confirmation; once confirmed it posts and the confirmation is kept", async () => {
  const sup = (await db.query(`INSERT INTO supplier (company_id, code, name, state_code) VALUES ($1,'V0002','Wire Co','33') RETURNING supplier_id`, [companyId])).rows[0].supplier_id as string;
  const base = { supplier_id: sup, warehouse_id: rawId, doc_date: "2026-12-14", documents: [] };
  const item2 = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id)
     SELECT company_id, 'RM-RATE', 'Wire', category_id, base_uom_id FROM item WHERE item_id = $1 RETURNING item_id`, [itemId])).rows[0].item_id as string;
  assert.equal((await call("POST", "/goods-receipts", makerToken, { ...base, lines: [{ item_id: item2, qty: "10", unit_rate: "100" }] })).status, 201);
  const moved = await call("POST", "/goods-receipts", makerToken, { ...base, lines: [{ item_id: item2, qty: "10", unit_rate: "120" }] });
  assert.equal(moved.status, 409);
  assert.equal(moved.body.code, "RATE_ALERT");
  assert.match(moved.body.message, /100 → 120/);
  const confirmed = await call("POST", "/goods-receipts", makerToken, { ...base, rate_alert_acknowledged: true, lines: [{ item_id: item2, qty: "10", unit_rate: "120" }] });
  assert.equal(confirmed.status, 201, JSON.stringify(confirmed.body));
  const flag = (await db.query(`SELECT rate_alert_acknowledged FROM goods_receipt WHERE goods_receipt_id = $1`, [confirmed.body.goods_receipt_id])).rows[0];
  assert.equal(flag.rate_alert_acknowledged, true);
});
