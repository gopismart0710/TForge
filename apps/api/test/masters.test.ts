// Master data API tests (Stage 1): suppliers, units of measure, warehouses, items.
// Real PostgreSQL and HTTP. Covers permissions, validation, references, duplicates, idempotency and audit.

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
let otherCompanyPlant: string;
let otherCompany: string;
let plant: string;
let category: string;
let uom: string;
let adminId: string;
let viewerToken: string;

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 8 });
  const tag = randomUUID().slice(0, 8);
  companyCode = `MD-${tag}`;

  const co = (await db.query(
    `INSERT INTO company (code, name, state_code) VALUES ($1,'Master Co','33') RETURNING company_id`, [companyCode])).rows[0].company_id as string;
  plant = (await db.query(
    `INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [co])).rows[0].plant_id as string;
  category = (await db.query(
    `INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [co])).rows[0].category_id as string;
  uom = (await db.query(
    `INSERT INTO uom (company_id, code) VALUES ($1,'NOS') RETURNING uom_id`, [co])).rows[0].uom_id as string;

  // A second company, to test that references across companies are refused
  const other = (await db.query(
    `INSERT INTO company (code, name, state_code) VALUES ($1,'Other Co','27') RETURNING company_id`, [`OT-${tag}`])).rows[0].company_id as string;
  otherCompany = other;
  otherCompanyPlant = (await db.query(
    `INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'X1','Other plant','27') RETURNING plant_id`, [other])).rows[0].plant_id as string;

  const hash = await hashPassword(PASSWORD);
  const mkRole = async (code: string, perms: string[]) => {
    const r = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,$2,$2) RETURNING role_id`, [co, code])).rows[0].role_id as string;
    await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = ANY($2)`, [r, perms]);
    return r;
  };
  const adminRole = await mkRole("MASTER_ADMIN", [
    "SUPPLIER.VIEW", "SUPPLIER.CREATE", "UOM.VIEW", "UOM.CREATE",
    "WAREHOUSE.VIEW", "WAREHOUSE.CREATE", "ITEM.VIEW", "ITEM.CREATE",
    "SUPPLIER.EDIT", "UOM.EDIT", "WAREHOUSE.EDIT", "ITEM.EDIT",
    "PLANT.VIEW", "PLANT.CREATE", "PLANT.EDIT", "FY.VIEW", "FY.CREATE", "FY.EDIT",
    "CATEGORY.VIEW", "CATEGORY.CREATE", "CATEGORY.EDIT",
  ]);
  const viewerRole = await mkRole("VIEWER", ["SUPPLIER.VIEW"]);

  const mkUser = async (name: string) => (await db.query(
    `INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`,
    [co, name, hash])).rows[0].user_id as string;
  adminId = await mkUser("admin");
  const viewerId = await mkUser("viewer");
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [adminId, adminRole, plant]);
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [viewerId, viewerRole, plant]);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;

  viewerToken = (await call("POST", "/auth/login", undefined, { company: companyCode, username: "viewer", password: PASSWORD })).body.token;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(method === "POST" || method === "PATCH" ? { "idempotency-key": randomUUID() } : {}), ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function adminToken(): Promise<string> {
  const r = await call("POST", "/auth/login", undefined, { company: companyCode, username: "admin", password: PASSWORD });
  assert.equal(r.status, 200);
  return r.body.token as string;
}

test("suppliers: create, list and audit", async () => {
  const token = await adminToken();
  const r = await call("POST", "/suppliers", token, { code: "S-1", name: "Supplier One", credit_days: 60 });
  assert.equal(r.status, 201);
  assert.equal(r.body.code, "S-1");

  const list = await call("GET", "/suppliers", token);
  assert.equal(list.status, 200);
  assert.ok(list.body.some((s: { code: string }) => s.code === "S-1"));

  const audit = await db.query(`SELECT action, user_id FROM audit_log WHERE entity_type='supplier' AND entity_id=$1`, [r.body.supplier_id]);
  assert.equal(audit.rows[0].action, "CREATE");
  assert.equal(audit.rows[0].user_id, adminId);
});

test("permission: a viewer can list suppliers but cannot create them (403, logged)", async () => {
  const r = await call("POST", "/suppliers", viewerToken, { code: "S-DENY", name: "No" });
  assert.equal(r.status, 403);
  const denied = await db.query(`SELECT 1 FROM audit_log WHERE action='DENY' AND reason='SUPPLIER.CREATE' AND user_id=(SELECT user_id FROM app_user WHERE username='viewer' AND company_id=(SELECT company_id FROM company WHERE code=$1))`, [companyCode]);
  assert.ok((denied.rowCount ?? 0) >= 1);
});

test("validation: unknown field type, wrong type, out of range and bad enum are refused with 400", async () => {
  const token = await adminToken();
  assert.equal((await call("POST", "/suppliers", token, { code: "S-2", name: "X", credit_days: -5 })).status, 400);
  assert.equal((await call("POST", "/suppliers", token, { code: "S-3", name: "X", credit_days: "60" })).status, 400);
  assert.equal((await call("POST", "/uoms", token, { code: "KG", decimals: 9 })).status, 400);
  assert.equal((await call("POST", "/uoms", token, { code: "KG", rounding_rule: "SOMETIMES" })).status, 400);
  assert.equal((await call("POST", "/warehouses", token, { code: "W9", name: "W", kind: "BOGUS", plant_id: plant })).status, 400);
});

test("uoms: create with rounding rule, duplicate refused with 409", async () => {
  const token = await adminToken();
  const r = await call("POST", "/uoms", token, { code: "MTRS", decimals: 3, rounding_rule: "UP" });
  assert.equal(r.status, 201);
  const dup = await call("POST", "/uoms", token, { code: "MTRS" });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.code, "DUPLICATE");
});

test("warehouses: plant must belong to the same company (cross-company reference refused)", async () => {
  const token = await adminToken();
  const bad = await call("POST", "/warehouses", token, { code: "W-X", name: "Wrong", kind: "RAW", plant_id: otherCompanyPlant });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, "REFERENCE");

  const ok = await call("POST", "/warehouses", token, { code: "RAW", name: "Raw store", kind: "RAW", plant_id: plant });
  assert.equal(ok.status, 201);
  const list = await call("GET", "/warehouses", token);
  assert.equal(list.body.length, 1);
});

test("items: created with valid category and UOM; cross-company UOM refused", async () => {
  const token = await adminToken();
  const ok = await call("POST", "/items", token, {
    code: "LH-100", description: "Lamp holder", category_id: category, base_uom_id: uom,
    inspection_required: true, hsn_code: "85369090",
  });
  assert.equal(ok.status, 201);

  const otherUom = (await db.query(
    `INSERT INTO uom (company_id, code) VALUES ($1, 'FOREIGN') RETURNING uom_id`,
    [otherCompany],
  )).rows[0].uom_id as string;
  const bad = await call("POST", "/items", token, { code: "LH-101", description: "X", category_id: category, base_uom_id: otherUom });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, "REFERENCE");
});

test("items: duplicate code refused with 409", async () => {
  const token = await adminToken();
  const r = await call("POST", "/items", token, { code: "LH-100", description: "Again", category_id: category, base_uom_id: uom });
  assert.equal(r.status, 409);
});

test("idempotency: repeating the same request returns the same answer and creates one record", async () => {
  const token = await adminToken();
  const key = randomUUID();
  const body = { code: "S-IDEM", name: "Idempotent supplier" };
  const first = await call("POST", "/suppliers", token, body, { "idempotency-key": key });
  const second = await call("POST", "/suppliers", token, body, { "idempotency-key": key });
  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.deepEqual(second.body, first.body);
  const count = await db.query(`SELECT count(*)::int AS n FROM supplier WHERE code='S-IDEM' AND company_id=(SELECT company_id FROM company WHERE code=$1)`, [companyCode]);
  assert.equal(count.rows[0].n, 1);
});

test("idempotency: the same key with a different request is refused with 422", async () => {
  const token = await adminToken();
  const key = randomUUID();
  await call("POST", "/suppliers", token, { code: "S-K1", name: "First" }, { "idempotency-key": key });
  const r = await call("POST", "/suppliers", token, { code: "S-K2", name: "Second" }, { "idempotency-key": key });
  assert.equal(r.status, 422);
  assert.equal(r.body.code, "IDEMPOTENCY_MISMATCH");
});

test("idempotency: simultaneous requests with one key create exactly one record", async () => {
  const token = await adminToken();
  const key = randomUUID();
  const body = { code: "S-RACE", name: "Race supplier" };
  const results = await Promise.all(
    Array.from({ length: 5 }, () => call("POST", "/suppliers", token, body, { "idempotency-key": key })),
  );
  for (const r of results) assert.equal(r.status, 201);
  const count = await db.query(`SELECT count(*)::int AS n FROM supplier WHERE code='S-RACE' AND company_id=(SELECT company_id FROM company WHERE code=$1)`, [companyCode]);
  assert.equal(count.rows[0].n, 1);
});

test("a failed create does not leave its idempotency key behind, so the corrected request can run", async () => {
  const token = await adminToken();
  const key = randomUUID();
  const bad = await call("POST", "/suppliers", token, { code: "S-RETRY" }, { "idempotency-key": key });
  assert.equal(bad.status, 400);
  const good = await call("POST", "/suppliers", token, { code: "S-RETRY", name: "Now complete" }, { "idempotency-key": key });
  assert.equal(good.status, 201);
});

test("amend: a supplier can be changed by sending only the changed fields, and the change is audited", async () => {
  const token = await adminToken();
  const created = await call("POST", "/suppliers", token, { code: "S-AMEND", name: "Before name", credit_days: 30 });
  assert.equal(created.status, 201);
  const id = created.body.supplier_id as string;

  const r = await call("PATCH", `/suppliers/${id}`, token, { name: "After name" });
  assert.equal(r.status, 200);
  assert.equal(r.body.name, "After name");
  assert.equal(r.body.code, undefined, "only the sent fields come back");

  const row = await db.query(`SELECT name, credit_days FROM supplier WHERE supplier_id=$1`, [id]);
  assert.equal(row.rows[0].name, "After name");
  assert.equal(row.rows[0].credit_days, 30, "fields not sent keep their values");

  const audit = await db.query(`SELECT action, user_id, before_json->>'name' AS old_name FROM audit_log WHERE entity_type='supplier' AND entity_id=$1 AND action='UPDATE'`, [id]);
  assert.equal(audit.rowCount, 1);
  assert.equal(audit.rows[0].user_id, adminId);
  assert.equal(audit.rows[0].old_name, "Before name");
});

test("amend: an empty change, a bad value, and a record from another company are refused", async () => {
  const token = await adminToken();
  const created = await call("POST", "/suppliers", token, { code: "S-AMEND2", name: "Keep", credit_days: 10 });
  const id = created.body.supplier_id as string;

  const none = await call("PATCH", `/suppliers/${id}`, token, {});
  assert.equal(none.status, 400);
  assert.equal(none.body.code, "VALIDATION");

  const bad = await call("PATCH", `/suppliers/${id}`, token, { credit_days: -5 });
  assert.equal(bad.status, 400);

  const otherCo = await db.query(`INSERT INTO supplier (company_id, code, name) VALUES ($1,'X-1','Elsewhere') RETURNING supplier_id`, [otherCompany]);
  const foreign = await call("PATCH", `/suppliers/${otherCo.rows[0].supplier_id}`, token, { name: "Hijack" });
  assert.equal(foreign.status, 404);
  const untouched = await db.query(`SELECT name FROM supplier WHERE supplier_id=$1`, [otherCo.rows[0].supplier_id]);
  assert.equal(untouched.rows[0].name, "Elsewhere");
});

test("deactivate: a deactivated unit of measure cannot be used on new records, and can be reactivated", async () => {
  const token = await adminToken();
  const u = await call("POST", "/uoms", token, { code: "DEACT" });
  assert.equal(u.status, 201);
  const off = await call("PATCH", `/uoms/${u.body.uom_id}`, token, { is_active: false });
  assert.equal(off.status, 200);
  assert.equal(off.body.is_active, false);

  const item = await call("POST", "/items", token, { code: "IT-DEACT", description: "Test", category_id: category, base_uom_id: u.body.uom_id });
  assert.equal(item.status, 400);
  assert.equal(item.body.code, "REFERENCE");

  const on = await call("PATCH", `/uoms/${u.body.uom_id}`, token, { is_active: true });
  assert.equal(on.status, 200);
  const ok = await call("POST", "/items", token, { code: "IT-DEACT", description: "Test", category_id: category, base_uom_id: u.body.uom_id });
  assert.equal(ok.status, 201);
});

test("reference lists: plants and item categories are readable by a signed-in user of the company only", async () => {
  const token = await adminToken();
  const plants = await call("GET", "/lookups/plants", token);
  assert.equal(plants.status, 200);
  assert.ok(plants.body.some((p: { plant_id: string }) => p.plant_id === plant));
  assert.ok(!plants.body.some((p: { plant_id: string }) => p.plant_id === otherCompanyPlant));
  const cats = await call("GET", "/lookups/item-categories", token);
  assert.equal(cats.status, 200);
  assert.ok(cats.body.some((c: { category_id: string }) => c.category_id === category));
  assert.equal((await call("GET", "/lookups/plants")).status, 401);
});

test("plants: create, amend and deactivate; state code is required", async () => {
  const token = await adminToken();
  const bad = await call("POST", "/plants", token, { code: "P-NOSTATE", name: "No state" });
  assert.equal(bad.status, 400);
  const created = await call("POST", "/plants", token, { code: "P-2", name: "Plant Two", state_code: "33", address: "Old road" });
  assert.equal(created.status, 201);
  const id = created.body.plant_id as string;
  const amended = await call("PATCH", `/plants/${id}`, token, { address: "New road" });
  assert.equal(amended.status, 200);
  const off = await call("PATCH", `/plants/${id}`, token, { is_active: false });
  assert.equal(off.body.is_active, false);
  const audit = await db.query(`SELECT count(*)::int AS n FROM audit_log WHERE entity_type='plant' AND entity_id=$1`, [id]);
  assert.equal(audit.rows[0].n, 3);
});

test("financial years: dates must be YYYY-MM-DD and the end must follow the start", async () => {
  const token = await adminToken();
  const badDate = await call("POST", "/financial-years", token, { code: "2099-00", start_date: "01/04/2099", end_date: "2100-03-31" });
  assert.equal(badDate.status, 400);
  assert.equal(badDate.body.code, "VALIDATION");
  const backwards = await call("POST", "/financial-years", token, { code: "2099-01", start_date: "2100-04-01", end_date: "2099-03-31" });
  assert.equal(backwards.status, 400);
  assert.equal(backwards.body.code, "BUSINESS_RULE");
  const ok = await call("POST", "/financial-years", token, { code: "2099-02", start_date: "2099-04-01", end_date: "2100-03-31" });
  assert.equal(ok.status, 201);
  const list = await call("GET", "/financial-years", token);
  assert.ok(list.body.some((f: { code: string }) => f.code === "2099-02"));
});

test("financial years: dates come back as plain YYYY-MM-DD text, on create and on the list", async () => {
  const token = await adminToken();
  const created = await call("POST", "/financial-years", token, { code: "2098-99", start_date: "2098-04-01", end_date: "2099-03-31" });
  assert.equal(created.status, 201);
  assert.equal(created.body.start_date, "2098-04-01");
  const list = await call("GET", "/financial-years", token);
  const row = list.body.find((f: { code: string }) => f.code === "2098-99");
  assert.equal(row.end_date, "2099-03-31");
  const amended = await call("PATCH", `/financial-years/${created.body.fy_id}`, token, { end_date: "2099-03-30" });
  assert.equal(amended.body.end_date, "2099-03-30");
});

test("plants: the full list keeps its fields (the dropdown list is separate, under /lookups)", async () => {
  const token = await adminToken();
  const list = await call("GET", "/plants", token);
  assert.equal(list.status, 200);
  const row = list.body.find((p: { plant_id: string }) => p.plant_id === plant);
  assert.equal(row.is_active, true);
  assert.equal(row.state_code, "33");
});

test("item categories: create with a class, amend, and a bad class is refused", async () => {
  const token = await adminToken();
  const bad = await call("POST", "/item-categories", token, { code: "IC-BAD", name: "Bad", item_class: "GADGET" });
  assert.equal(bad.status, 400);
  const created = await call("POST", "/item-categories", token, { code: "IC-1", name: "Castings", item_class: "RAW" });
  assert.equal(created.status, 201);
  const amended = await call("PATCH", `/item-categories/${created.body.category_id}`, token, { name: "Castings and forgings" });
  assert.equal(amended.status, 200);
  assert.equal(amended.body.name, "Castings and forgings");
  const list = await call("GET", "/item-categories", token);
  assert.ok(list.body.some((c: { code: string }) => c.code === "IC-1"));
});
