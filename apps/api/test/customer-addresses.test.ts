// Customer addresses (point 3): bill-to and ship-to addresses per customer, one default of each kind.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "correct-horse-battery";
let db: pg.Pool;
let server: Server;
let base: string;
let companyCode: string;
let company: string;
let customerId: string;
let token: string;

async function call(method: string, path: string, t?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}), ...(method === "POST" || method === "PATCH" ? { "idempotency-key": randomUUID() } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  companyCode = `CA-${randomUUID().slice(0, 8)}`;
  company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Address Co','33') RETURNING company_id`, [companyCode])).rows[0].company_id;
  const plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  customerId = (await db.query(`INSERT INTO customer (company_id,code,name,state_code) VALUES ($1,'C-1','Dhanam Auto','33') RETURNING customer_id`, [company])).rows[0].customer_id;
  const role = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'CUST','CUST') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = ANY($2)`, [role, ["CUSTOMER.VIEW", "CUSTOMER.CREATE", "CUSTOMER.EDIT"]]);
  const u = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'cust','cust',$2) RETURNING user_id`, [company, await hashPassword(PASSWORD)])).rows[0].user_id;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [u, role, plant]);
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  token = (await call("POST", "/auth/login", undefined, { company: companyCode, username: "cust", password: PASSWORD })).body.token;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("a customer can have several bill-to and ship-to addresses", async () => {
  const a = await call("POST", "/customer-addresses", token, { customer_id: customerId, kind: "SHIP_TO", label: "Plant 1 gate", line1: "12 Industrial Estate", city: "Coimbatore", state_code: "33", pincode: "641001", is_default: true, is_active: true });
  const b = await call("POST", "/customer-addresses", token, { customer_id: customerId, kind: "SHIP_TO", label: "Warehouse", line1: "Plot 7 Hosur Road", city: "Hosur", state_code: "33", is_default: false, is_active: true });
  const c = await call("POST", "/customer-addresses", token, { customer_id: customerId, kind: "BILL_TO", label: "Head office", line1: "1 Main Street", state_code: "33", is_default: true, is_active: true });
  assert.equal(a.status, 201, JSON.stringify(a.body));
  assert.equal(b.status, 201, JSON.stringify(b.body));
  assert.equal(c.status, 201, JSON.stringify(c.body));
});

test("only one default address of each kind per customer", async () => {
  const r = await call("POST", "/customer-addresses", token, { customer_id: customerId, kind: "SHIP_TO", label: "Second default", line1: "Elsewhere", is_default: true, is_active: true });
  assert.ok(r.status >= 400, `expected refusal, got ${r.status}`);
});

test("the customer's main address fields are saved", async () => {
  const r = await call("PATCH", `/customers/${customerId}`, token, { address_line1: "1 Main Street", city: "Coimbatore", pincode: "641001" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const row = (await db.query(`SELECT address_line1, city, pincode FROM customer WHERE customer_id = $1`, [customerId])).rows[0];
  assert.equal(row.address_line1, "1 Main Street");
  assert.equal(row.city, "Coimbatore");
  assert.equal(row.pincode, "641001");
});

test("the customer lookup lists the company's active customers", async () => {
  const r = await call("GET", "/lookups/customers", token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(r.body.some((x: { customer_id: string }) => x.customer_id === customerId));
});

test("the address list returns a plain array the order form can filter", async () => {
  const r = await call("GET", "/customer-addresses", token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(Array.isArray(r.body), "expected an array");
  assert.ok(r.body.some((x: { customer_id: string; is_default: boolean; kind: string }) => x.customer_id === customerId && x.is_default && x.kind === "SHIP_TO"));
});
