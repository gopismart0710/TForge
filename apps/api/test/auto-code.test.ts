// Supplier codes are generated: V0001, V0002, ... skipping codes already in use; codes cannot be typed or changed (real PostgreSQL, real HTTP).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "autocode-password-123";

let db: pg.Pool;
let server: Server;
let base: string;
let company: string;
let companyId: string;
let token: string;
let firstId: string;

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
  company = `AUT-${randomUUID().slice(0, 8)}`;
  companyId = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Auto Co','33') RETURNING company_id`, [company])).rows[0].company_id as string;
  const plantId = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
  const r = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,'SUP','SUP') RETURNING role_id`, [companyId])).rows[0].role_id as string;
  for (const p of ["SUPPLIER.VIEW", "SUPPLIER.CREATE", "SUPPLIER.EDIT"]) {
    await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = $2`, [r, p]);
  }
  const id = (await db.query(`INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,'buyer','Buyer',$2) RETURNING user_id`, [companyId, await hashPassword(PASSWORD)])).rows[0].user_id as string;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [id, r, plantId]);
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  token = (await call("POST", "/auth/login", undefined, { company, username: "buyer", password: PASSWORD })).body.token as string;
});

after(async () => {
  server?.close();
  await db?.end();
});

test("new suppliers get V0001, V0002, V0003 in order", async () => {
  const codes: string[] = [];
  for (const name of ["Alpha Steel", "Beta Traders", "Gamma Castings"]) {
    const r = await call("POST", "/suppliers", token, { name, state_code: "33" });
    assert.equal(r.status, 201);
    codes.push(r.body.code);
    if (name === "Alpha Steel") firstId = r.body.supplier_id;
  }
  assert.deepEqual(codes, ["V0001", "V0002", "V0003"]);
});

test("a typed code is refused, and so is a code change on an existing supplier", async () => {
  assert.equal((await call("POST", "/suppliers", token, { code: "X1", name: "Typed" })).status, 400);
  const r = await call("PATCH", `/suppliers/${firstId}`, token, { code: "V9999" });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /cannot be changed/);
});

test("amending the name keeps the code; codes already in use are skipped", async () => {
  const ok = await call("PATCH", `/suppliers/${firstId}`, token, { name: "Alpha Steel Pvt" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.code === undefined || ok.body.code === "V0001", true);
  const row = (await db.query(`SELECT code, name FROM supplier WHERE supplier_id = $1`, [firstId])).rows[0];
  assert.equal(row.code, "V0001");
  assert.equal(row.name, "Alpha Steel Pvt");
  await db.query(`INSERT INTO supplier (company_id, code, name) VALUES ($1,'V0004','Hand made')`, [companyId]);
  const next = await call("POST", "/suppliers", token, { name: "Delta" });
  assert.equal(next.body.code, "V0005", "V0004 is already in use, so the next free code is taken");
});
