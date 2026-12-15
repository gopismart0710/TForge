// Warehouse switch: with warehouses off, every active plant has one default warehouse per kind; new plants get them too.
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
let token: string;
let plantOne: string;

async function call(method: string, path: string, t?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}), ...(method === "POST" || method === "PATCH" ? { "idempotency-key": randomUUID() } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

function rowsOf(body: unknown): Array<{ code: string; kind: string; plant_id: string }> {
  const b = body as Record<string, unknown>;
  return (Array.isArray(body) ? body : b.rows ?? b.items ?? b.data) as Array<{ code: string; kind: string; plant_id: string }>;
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const code = `WHS-${randomUUID().slice(0, 6)}`;
  const company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Warehouse Co','33') RETURNING company_id`, [code])).rows[0].company_id;
  const role = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'ADMIN','Admin') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code LIKE 'PLANT.%' OR code LIKE 'COMPANY.%' OR code LIKE 'WAREHOUSE.%'`, [role]);
  plantOne = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  const user = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'admin','Admin',$2) RETURNING user_id`, [company, await hashPassword(PASSWORD)])).rows[0].user_id;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [user, role, plantOne]);
  token = (await call("POST", "/auth/login", undefined, { company: code, username: "admin", password: PASSWORD })).body.token;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("the company uses warehouses by default", async () => {
  const r = await call("GET", "/company", token);
  assert.equal(r.body.use_warehouses, true);
});

test("switching warehouses off gives each plant one default warehouse per kind", async () => {
  const off = await call("PATCH", "/company", token, { use_warehouses: false });
  assert.equal(off.status, 200);
  const list = rowsOf((await call("GET", "/warehouses", token)).body);
  const mine = list.filter((w) => w.plant_id === plantOne && w.code.startsWith("DEF-"));
  assert.equal(mine.length, 7);
  assert.ok(mine.some((w) => w.code === "DEF-RAW" && w.kind === "RAW"));
  assert.ok(mine.some((w) => w.code === "DEF-VENDOR" && w.kind === "VENDOR"));
});

test("a plant created while warehouses are off gets its defaults too", async () => {
  const plant = await call("POST", "/plants", token, { code: "P2", name: "Plant 2", state_code: "33", is_active: true });
  assert.equal(plant.status, 201);
  const list = rowsOf((await call("GET", "/warehouses", token)).body);
  const mine = list.filter((w) => w.plant_id === plant.body.plant_id && w.code.startsWith("DEF-"));
  assert.equal(mine.length, 7);
});

test("switching back on keeps the default warehouses (nothing is deleted)", async () => {
  const on = await call("PATCH", "/company", token, { use_warehouses: true });
  assert.equal(on.status, 200);
  const list = rowsOf((await call("GET", "/warehouses", token)).body);
  assert.equal(list.filter((w) => w.plant_id === plantOne && w.code.startsWith("DEF-")).length, 7);
});
