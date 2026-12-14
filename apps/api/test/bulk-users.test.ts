// Bulk user creation: "User 1" to "User 15" with no usable password, listed for approval rights (real PostgreSQL, real HTTP).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "bulk-password-123";

let db: pg.Pool;
let server: Server;
let base: string;
let company: string;
let companyId: string;
let adminToken: string;
let clerkToken: string;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  if ((method === "POST" || method === "PATCH") && !path.startsWith("/auth/")) headers["idempotency-key"] = randomUUID();
  const res = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 5 });
  company = `BLK-${randomUUID().slice(0, 8)}`;
  companyId = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Bulk Co','33') RETURNING company_id`, [company])).rows[0].company_id as string;
  const plantId = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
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
  await mk("admin", await role("ADM", ["USER.CREATE", "USER.EDIT", "APPROVAL.VIEW"]));
  await mk("clerk", await role("CLK", ["APPROVAL.VIEW"]));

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

test("an administrator creates User 1 to User 3; they are listed and cannot sign in without a password", async () => {
  const r = await call("POST", "/users/bulk", adminToken, { prefix: "User", from: 1, to: 3 });
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.created, ["User 1", "User 2", "User 3"]);
  const list = await call("GET", "/lookups/users", adminToken);
  const names = list.body.map((u: { username: string }) => u.username);
  assert.ok(names.includes("user1") && names.includes("user3"));
  const attempt = await call("POST", "/auth/login", undefined, { company, username: "user1", password: "anything-at-all-123" });
  assert.equal(attempt.status, 401, "a new user cannot sign in before a password is set");
});

test("a repeated run that clashes with existing names is refused, and nothing new is created", async () => {
  const before = (await db.query(`SELECT count(*)::int AS n FROM app_user WHERE company_id = $1`, [companyId])).rows[0].n;
  const r = await call("POST", "/users/bulk", adminToken, { prefix: "User", from: 2, to: 5 });
  assert.equal(r.status, 409);
  const after = (await db.query(`SELECT count(*)::int AS n FROM app_user WHERE company_id = $1`, [companyId])).rows[0].n;
  assert.equal(after, before);
});

test("bad ranges and names are refused; a user without the create right cannot create", async () => {
  assert.equal((await call("POST", "/users/bulk", adminToken, { prefix: "User", from: 9, to: 3 })).status, 400);
  assert.equal((await call("POST", "/users/bulk", adminToken, { prefix: "User", from: 1, to: 60 })).status, 400);
  assert.equal((await call("POST", "/users/bulk", adminToken, { prefix: "U$er", from: 1, to: 2 })).status, 400);
  assert.equal((await call("POST", "/users/bulk", clerkToken, { prefix: "Temp", from: 1, to: 2 })).status, 403);
});

test("an administrator renames a user; the sign-in name must stay unique; the change is audited", async () => {
  const id = (await db.query(`SELECT user_id FROM app_user WHERE company_id = $1 AND username = 'user2'`, [companyId])).rows[0].user_id as string;
  const ok = await call("PATCH", `/users/${id}`, adminToken, { display_name: "Ravi Kumar", username: "ravi" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.username, "ravi");
  assert.equal(ok.body.display_name, "Ravi Kumar");
  const clash = await call("PATCH", `/users/${id}`, adminToken, { username: "user3" });
  assert.equal(clash.status, 409);
  assert.equal((await call("PATCH", `/users/${id}`, adminToken, { username: "x" })).status, 400);
  assert.equal((await call("PATCH", `/users/${id}`, adminToken, {})).status, 400);
  assert.equal((await call("PATCH", `/users/${id}`, clerkToken, { display_name: "Nope" })).status, 403);
  const audit = (await db.query(`SELECT count(*)::int AS n FROM audit_log WHERE entity_type = 'app_user' AND entity_id = $1 AND action = 'UPDATE'`, [id])).rows[0].n;
  assert.ok(audit >= 1, "the rename is in the audit trail");
});
