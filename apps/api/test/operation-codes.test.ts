// Operation (process) codes are generated per company as PRC-001, PRC-002 ...; they cannot be typed or changed.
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
let codeA: string;
let tokenA: string;
let codeB: string;
let tokenB: string;

async function call(method: string, path: string, t?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}), ...(method === "POST" || method === "PATCH" ? { "idempotency-key": randomUUID() } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function makeCompany(label: string) {
  const code = `OC-${label}-${randomUUID().slice(0, 6)}`;
  const company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,$2,'33') RETURNING company_id`, [code, `Ops ${label}`])).rows[0].company_id;
  const role = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'OPS','Ops') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('OPERATION.VIEW','OPERATION.CREATE','OPERATION.EDIT')`, [role]);
  const plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  const user = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'ops','Ops',$2) RETURNING user_id`, [company, await hashPassword(PASSWORD)])).rows[0].user_id;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [user, role, plant]);
  const token = (await call("POST", "/auth/login", undefined, { company: code, username: "ops", password: PASSWORD })).body.token as string;
  return { code, token };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 6 });
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const a = await makeCompany("A");
  codeA = a.code; tokenA = a.token;
  const b = await makeCompany("B");
  codeB = b.code; tokenB = b.token;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("the first process in a company is PRC-001, then PRC-002", async () => {
  const one = await call("POST", "/operations", tokenA, { name: "Cutting" });
  assert.equal(one.status, 201);
  assert.equal(one.body.code, "PRC-001");
  const two = await call("POST", "/operations", tokenA, { name: "Crimping" });
  assert.equal(two.status, 201);
  assert.equal(two.body.code, "PRC-002");
});

test("a typed process code is refused", async () => {
  const r = await call("POST", "/operations", tokenA, { code: "CUT", name: "Typed" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "VALIDATION");
});

test("the code cannot be changed on amendment", async () => {
  const listed = (await call("GET", "/operations", tokenA)).body;
  const list = (Array.isArray(listed) ? listed : listed.rows ?? listed.items ?? listed.data) as Array<{ operation_id: string; code: string }>;
  const first = list.find((o) => o.code === "PRC-001");
  assert.ok(first);
  const r = await call("PATCH", `/operations/${first.operation_id}`, tokenA, { code: "PRC-999" });
  assert.equal(r.status, 400);
  const name = await call("PATCH", `/operations/${first.operation_id}`, tokenA, { name: "Cutting (renamed)" });
  assert.equal(name.status, 200);
  const relisted = (await call("GET", "/operations", tokenA)).body;
  const rows = (Array.isArray(relisted) ? relisted : relisted.rows ?? relisted.items ?? relisted.data) as Array<{ operation_id: string; code: string; name: string }>;
  const after = rows.find((o) => o.operation_id === first.operation_id);
  assert.equal(after?.code, "PRC-001");
  assert.equal(after?.name, "Cutting (renamed)");
});

test("another company starts its own count at PRC-001", async () => {
  const r = await call("POST", "/operations", tokenB, { name: "Plating" });
  assert.equal(r.status, 201);
  assert.equal(r.body.code, "PRC-001");
});
