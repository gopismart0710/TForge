// Supplier names are unique; a supplier can be deleted only when it has no transactions (real PostgreSQL, real HTTP).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "supplier-rules-password-123";

let db: pg.Pool;
let server: Server;
let base: string;
let company: string;
let companyId: string;
let plantId: string;
let fyId: string;
let rawId: string;
let adminToken: string;
let clerkToken: string;

async function call(method: string, path: string, tok?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (tok) headers.authorization = `Bearer ${tok}`;
  if ((method === "POST" || method === "PATCH") && !path.startsWith("/auth/")) headers["idempotency-key"] = randomUUID();
  const res = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 5 });
  company = `SDL-${randomUUID().slice(0, 8)}`;
  companyId = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Supplier Rules Co','33') RETURNING company_id`, [company])).rows[0].company_id as string;
  plantId = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
  fyId = (await db.query(`INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [companyId])).rows[0].fy_id as string;
  rawId = (await db.query(`INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1,$2,'RM1','RAW','Raw') RETURNING warehouse_id`, [companyId, plantId])).rows[0].warehouse_id as string;
  const hash = await hashPassword(PASSWORD);
  const role = async (code: string, perms: string[]) => {
    const r = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,$2,$2) RETURNING role_id`, [companyId, code])).rows[0].role_id as string;
    for (const p of perms) await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = $2`, [r, p]);
    return r;
  };
  const mk = async (username: string, roleId: string) => {
    const id = (await db.query(`INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [companyId, username, hash])).rows[0].user_id as string;
    await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [id, roleId, plantId]);
  };
  await mk("admin", await role("ADM", ["SUPPLIER.VIEW", "SUPPLIER.CREATE", "SUPPLIER.EDIT", "SUPPLIER.DELETE", "GOODS_RECEIPT.CREATE", "GOODS_RECEIPT.VIEW"]));
  await mk("clerk", await role("CLK", ["SUPPLIER.VIEW", "SUPPLIER.CREATE", "SUPPLIER.EDIT"]));
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const login = async (u: string) => (await call("POST", "/auth/login", undefined, { company, username: u, password: PASSWORD })).body.token as string;
  adminToken = await login("admin");
  clerkToken = await login("clerk");
});

after(async () => {
  server?.close();
  await db?.end();
});

test("a supplier name already in use is refused, ignoring case and extra spaces, on create and on amend", async () => {
  const first = await call("POST", "/suppliers", adminToken, { name: "AVR Engineering Services" });
  assert.equal(first.status, 201);
  const dup = await call("POST", "/suppliers", adminToken, { name: "  avr   engineering SERVICES " });
  assert.equal(dup.status, 409);
  assert.match(dup.body.message, new RegExp(`already exists \\(code ${first.body.code}\\)`));
  const other = await call("POST", "/suppliers", adminToken, { name: "Besmak" });
  assert.equal(other.status, 201);
  const clash = await call("PATCH", `/suppliers/${other.body.supplier_id}`, adminToken, { name: "AVR ENGINEERING SERVICES" });
  assert.equal(clash.status, 409);
  const same = await call("PATCH", `/suppliers/${first.body.supplier_id}`, adminToken, { name: "AVR Engineering Services" });
  assert.equal(same.status, 200, "keeping its own name is not a duplicate");
});

test("a supplier with no transactions can be deleted; it leaves the list and its checklist goes with it", async () => {
  const s = await call("POST", "/suppliers", adminToken, { name: "Temporary Supplier" });
  await call("POST", `/suppliers/${s.body.supplier_id}/document-rules`, adminToken, { rules: [{ doc_code: "INVOICE", is_required: true }] });
  const del = await call("DELETE", `/suppliers/${s.body.supplier_id}`, adminToken);
  assert.equal(del.status, 200);
  const list = await call("GET", "/suppliers", adminToken);
  assert.ok(!list.body.some((x: { supplier_id: string }) => x.supplier_id === s.body.supplier_id));
  const rules = (await db.query(`SELECT count(*)::int AS n FROM supplier_document_rule WHERE supplier_id = $1`, [s.body.supplier_id])).rows[0].n;
  assert.equal(rules, 0);
});

test("a supplier with a goods receipt cannot be deleted; it must be deactivated instead", async () => {
  const s = await call("POST", "/suppliers", adminToken, { name: "Busy Supplier" });
  const item = (await db.query(`SELECT 1`)).rowCount;
  void item;
  const cat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'RM','Raw','RAW') ON CONFLICT (company_id, code) DO UPDATE SET name = EXCLUDED.name RETURNING category_id`, [companyId])).rows[0].category_id as string;
  const uom = (await db.query(`INSERT INTO uom (company_id, code) VALUES ($1,'NOS') ON CONFLICT (company_id, code) DO UPDATE SET code = EXCLUDED.code RETURNING uom_id`, [companyId])).rows[0].uom_id as string;
  const itemId = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,'RM-BUSY','Busy item',$2,$3) RETURNING item_id`, [companyId, cat, uom])).rows[0].item_id as string;
  const rc = await call("POST", "/goods-receipts", adminToken, {
    supplier_id: s.body.supplier_id, warehouse_id: rawId, fy_id: fyId, doc_date: "2026-12-14", documents: [], rate_alert_acknowledged: true,
    lines: [{ item_id: itemId, qty: "5", unit_rate: "2" }],
  });
  assert.equal(rc.status, 201, JSON.stringify(rc.body));
  const del = await call("DELETE", `/suppliers/${s.body.supplier_id}`, adminToken);
  assert.equal(del.status, 400);
  assert.match(del.body.message, /deactivate it instead/);
  const still = await db.query(`SELECT 1 FROM supplier WHERE supplier_id = $1`, [s.body.supplier_id]);
  assert.equal(still.rowCount, 1);
});

test("a user without the delete right cannot delete a supplier", async () => {
  const s = await call("POST", "/suppliers", adminToken, { name: "Protected Supplier" });
  assert.equal((await call("DELETE", `/suppliers/${s.body.supplier_id}`, clerkToken)).status, 403);
});
