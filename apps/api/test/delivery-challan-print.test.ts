// Delivery challan for printing: a dispatched challan can be read back with its parties, item lines and
// quantities, for the challan and packing list. Cost is never included in what is printed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "challan-print-123";
const CODE = `CP-${randomUUID().slice(0, 8)}`;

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
let dispatchToken: string;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  if (method === "POST") headers["idempotency-key"] = randomUUID();
  const res = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  companyId = (await db.query(`INSERT INTO company (code, name, state_code, gstin) VALUES ($1,'Challan Print Co','33','33ABCDE1234F1Z5') RETURNING company_id`, [CODE])).rows[0].company_id as string;
  plantId = (await db.query(`INSERT INTO plant (company_id, code, name, state_code, address) VALUES ($1,'P1','Plant One','33','12 Mill Road, Coimbatore') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
  fyId = (await db.query(`INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES ($1,'2026-27','2020-04-01','2035-03-31') RETURNING fy_id`, [companyId])).rows[0].fy_id as string;
  customerId = (await db.query(`INSERT INTO customer (company_id, code, name, state_code, gstin, credit_limit) VALUES ($1,'C1','Buyer Traders','33','33BUYER1234F1Z9',0) RETURNING customer_id`, [companyId])).rows[0].customer_id as string;
  const cat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'FG','Finished','FINISHED') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  uomId = (await db.query(`INSERT INTO uom (company_id, code) VALUES ($1,'NOS') RETURNING uom_id`, [companyId])).rows[0].uom_id as string;
  itemId = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id, hsn_code) VALUES ($1,'HV-100','Hydraulic valve',$2,$3,'8481') RETURNING item_id`, [companyId, cat, uomId])).rows[0].item_id as string;
  fgWarehouseId = (await db.query(`INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1,$2,'FG1','FINISHED','Finished goods') RETURNING warehouse_id`, [companyId, plantId])).rows[0].warehouse_id as string;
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
  };
  const sales = await mkRole("SALES", ["SALES_ORDER.CREATE", "SALES_ORDER.VIEW", "RECEIPT.CREATE", "RECEIPT.VIEW"]);
  const approver = await mkRole("SO_APPROVER", ["SALES_ORDER.VIEW", "SALES_ORDER.APPROVE"]);
  const dispatcher = await mkRole("DISPATCHER", ["SALES_ORDER.VIEW", "DISPATCH.VIEW", "DISPATCH.CREATE", "INVOICE.VIEW"]);
  await mkUser("sales", sales);
  await mkUser("approver", approver);
  await mkUser("dispatcher", dispatcher);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const login = async (username: string) => {
    const r = await call("POST", "/auth/login", undefined, { company: CODE, username, password: PASSWORD });
    assert.equal(r.status, 200, `login ${username}`);
    return r.body.token as string;
  };
  salesToken = await login("sales");
  dispatchToken = await login("dispatcher");
  const approverToken = await login("approver");

  // One order for 5 units, approved by someone else, then dispatched.
  const so = await call("POST", "/sales-orders", salesToken, { customer_po_no: "TEST-PO-1", 
    customer_id: customerId, plant_id: plantId, fy_id: fyId, doc_date: "2026-12-17", order_type: "REGULAR",
    lines: [{ item_id: itemId, uom_id: uomId, qty: "5", rate: "100", discount_pct: "0", tax_rate_pct: "18" }],
  });
  assert.equal(so.status, 201, JSON.stringify(so.body));
  const ap = await call("POST", `/sales-orders/${so.body.sales_order_id}/approve`, approverToken, {});
  assert.equal(ap.status, 200, JSON.stringify(ap.body));
  challanId = "";
  orderId = so.body.sales_order_id as string;
  lineId = (await db.query(`SELECT sales_order_line_id FROM sales_order_line WHERE sales_order_id = $1`, [orderId])).rows[0].sales_order_line_id as string;
});

let orderId = "";
let lineId = "";
let challanId = "";

after(async () => {
  server?.close();
  await db?.end();
});

test("a dispatched challan is readable for printing with parties and item lines", async () => {
  const d = await call("POST", `/sales-orders/${orderId}/dispatch`, dispatchToken, {
    warehouse_id: fgWarehouseId, doc_date: "2026-12-17", lines: [{ sales_order_line_id: lineId, qty: "5" }],
  });
  assert.equal(d.status, 201, JSON.stringify(d.body));
  challanId = d.body.delivery_challan_id as string;

  const r = await call("GET", `/delivery-challans/${challanId}`, dispatchToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.company_name, "Challan Print Co");
  assert.equal(r.body.company_gstin, "33ABCDE1234F1Z5");
  assert.equal(r.body.plant_name, "Plant One");
  assert.equal(r.body.plant_address, "12 Mill Road, Coimbatore");
  assert.equal(r.body.customer_name, "Buyer Traders");
  assert.equal(r.body.customer_gstin, "33BUYER1234F1Z9");
  assert.ok(typeof r.body.sales_order_no === "string" && r.body.sales_order_no.length > 0, "the challan shows its sales order number");
  assert.equal(r.body.lines.length, 1);
  assert.equal(r.body.lines[0].item_code, "HV-100");
  assert.equal(r.body.lines[0].item_description, "Hydraulic valve");
  assert.equal(r.body.lines[0].hsn_code, "8481");
  assert.equal(r.body.lines[0].uom, "NOS");
  assert.equal(r.body.lines[0].qty, "5.000");
});

test("the printed challan carries no cost or value", async () => {
  const r = await call("GET", `/delivery-challans/${challanId}`, dispatchToken);
  const text = JSON.stringify(r.body);
  assert.ok(!/cost|value/i.test(text), "cost or value must not be in the printed challan");
});

test("a user without dispatch view rights cannot read the challan", async () => {
  const r = await call("GET", `/delivery-challans/${challanId}`, salesToken);
  assert.equal(r.status, 403);
});

test("an unknown challan is not found", async () => {
  const r = await call("GET", `/delivery-challans/${randomUUID()}`, dispatchToken);
  assert.equal(r.status, 404);
});
