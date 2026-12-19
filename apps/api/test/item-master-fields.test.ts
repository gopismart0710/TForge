// Item master (migration 060): tax code, material type and spec, alternative UOM with its conversion, customer item class.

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
let rawCat: string;
let uomId: string;
let altUomId: string;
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
  companyCode = `IM-${randomUUID().slice(0, 8)}`;
  company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Item Master Co','33') RETURNING company_id`, [companyCode])).rows[0].company_id;
  const plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  uomId = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'M') RETURNING uom_id`, [company])).rows[0].uom_id;
  altUomId = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'COIL') RETURNING uom_id`, [company])).rows[0].uom_id;
  rawCat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'WIRE','Wire','RAW') RETURNING category_id`, [company])).rows[0].category_id;
  const role = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'MASTER','MASTER') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = ANY($2)`, [role, ["ITEM.VIEW", "ITEM.CREATE", "ITEM.EDIT", "CATEGORY.VIEW", "CATEGORY.CREATE"]]);
  const u = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'master','master',$2) RETURNING user_id`, [company, await hashPassword(PASSWORD)])).rows[0].user_id;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [u, role, plant]);
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  token = (await call("POST", "/auth/login", undefined, { company: companyCode, username: "master", password: PASSWORD })).body.token;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("an item keeps its tax code, material type and spec, and its alternative unit with the conversion", async () => {
  const r = await call("POST", "/items", token, {
    code: "WIRE-20", description: "Copper wire 20/0.18", category_id: rawCat, base_uom_id: uomId,
    tax_code: "GST-18", material_type: "Wire", material_spec: "20/0.18", alt_uom_id: altUomId, base_qty_per_alt: "90",
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const row = (await db.query(`SELECT tax_code, material_type, material_spec, alt_uom_id, base_qty_per_alt::text FROM item WHERE item_id = $1`, [r.body.item_id ?? r.body.id])).rows[0];
  assert.equal(row.tax_code, "GST-18");
  assert.equal(row.material_type, "Wire");
  assert.equal(row.material_spec, "20/0.18");
  assert.equal(row.alt_uom_id, altUomId);
  assert.equal(row.base_qty_per_alt, "90.000");
});

test("a finished-goods item needs a drawing number, on create and on change", async () => {
  const fgCat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ((SELECT company_id FROM item_category WHERE category_id = $1),'FGDWG','FG drawing','FINISHED') RETURNING category_id`, [rawCat])).rows[0].category_id;
  const noDwg = await call("POST", "/items", token, { code: "FG-NODWG", description: "FG without drawing", category_id: fgCat, base_uom_id: uomId });
  assert.equal(noDwg.status, 400, "refused without a drawing number");
  const withDwg = await call("POST", "/items", token, { code: "FG-DWG", description: "FG with drawing", category_id: fgCat, base_uom_id: uomId, drawing_no: "DRW-100" });
  assert.equal(withDwg.status, 201, JSON.stringify(withDwg.body));
  const id = withDwg.body.item_id ?? withDwg.body.id;
  const change = await call("PATCH", `/items/${id}`, token, { drawing_no: "DRW-101" });
  assert.equal(change.status, 200, JSON.stringify(change.body));
  const raw = await call("POST", "/items", token, { code: "RAW-NODWG", description: "Raw without drawing", category_id: rawCat, base_uom_id: uomId });
  assert.equal(raw.status, 201, "raw material does not need a drawing number");
});

test("a customer item category is accepted", async () => {
  const r = await call("POST", "/item-categories", token, { code: "CUST", name: "Customer items", item_class: "CUSTOMER_ITEM" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
});

test("an alternative unit without a conversion is refused by the database", async () => {
  const r = await call("POST", "/items", token, {
    code: "WIRE-BAD", description: "Bad alt", category_id: rawCat, base_uom_id: uomId, alt_uom_id: altUomId,
  });
  assert.ok(r.status >= 400, `expected refusal, got ${r.status}`);
});
