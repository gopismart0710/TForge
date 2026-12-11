// API and authentication tests (Stage 1). Real PostgreSQL and a real HTTP server on a random port.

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
let viewerId: string;
let clerkId: string;
let noRoleId: string;

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 5 });
  const tag = randomUUID().slice(0, 8);
  companyCode = `API-${tag}`;

  const co = (await db.query(
    `INSERT INTO company (code, name, state_code) VALUES ($1,'API Co','33') RETURNING company_id`,
    [companyCode],
  )).rows[0].company_id as string;
  const plant = (await db.query(
    `INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`,
    [co],
  )).rows[0].plant_id as string;

  // Roles, built from the seeded permission codes
  const role = async (code: string, perms: string[]) => {
    const r = (await db.query(
      `INSERT INTO role (company_id, code, name) VALUES ($1,$2,$2) RETURNING role_id`,
      [co, code],
    )).rows[0].role_id as string;
    for (const p of perms) {
      await db.query(
        `INSERT INTO role_permission (role_id, permission_id)
         SELECT $1, permission_id FROM permission WHERE code = $2`,
        [r, p],
      );
    }
    return r;
  };
  const viewerRole = await role("VIEWER", ["CUSTOMER.VIEW"]);
  const clerkRole = await role("CLERK", ["CUSTOMER.VIEW", "CUSTOMER.CREATE"]);

  const hash = await hashPassword(PASSWORD);
  const user = async (name: string) => (await db.query(
    `INSERT INTO app_user (company_id, username, display_name, password_hash)
     VALUES ($1,$2,$2,$3) RETURNING user_id`,
    [co, name, hash],
  )).rows[0].user_id as string;
  viewerId = await user("viewer");
  clerkId = await user("clerk");
  noRoleId = await user("norole");

  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [viewerId, viewerRole, plant]);
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [clerkId, clerkRole, plant]);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  base = `http://127.0.0.1:${port}/api/v1`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(method === "POST" || method === "PATCH" ? { "idempotency-key": randomUUID() } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function signIn(username: string, password = PASSWORD): Promise<string> {
  const r = await call("POST", "/auth/login", undefined, { company: companyCode, username, password });
  assert.equal(r.status, 200, `login failed for ${username}`);
  return r.body.token as string;
}

test("unauthenticated request to a protected route is refused with 401", async () => {
  const r = await call("GET", "/customers");
  assert.equal(r.status, 401);
  assert.equal(r.body.code, "UNAUTHENTICATED");
});

test("login: wrong password gives 401 with the same message as an unknown user (no enumeration)", async () => {
  const wrong = await call("POST", "/auth/login", undefined, { company: companyCode, username: "viewer", password: "not-the-password" });
  const unknown = await call("POST", "/auth/login", undefined, { company: companyCode, username: "nobody-here", password: PASSWORD });
  assert.equal(wrong.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(wrong.body.message, unknown.body.message);
});

test("login: a request without required fields is refused with 400", async () => {
  const r = await call("POST", "/auth/login", undefined, { company: companyCode });
  assert.equal(r.status, 400);
});

test("session: login token identifies the user; logout ends the session", async () => {
  const token = await signIn("viewer");
  const me = await call("GET", "/auth/me", token);
  assert.equal(me.status, 200);
  assert.equal(me.body.username, "viewer");

  const out = await call("POST", "/auth/logout", token);
  assert.equal(out.status, 204);
  const after = await call("GET", "/auth/me", token);
  assert.equal(after.status, 401, "token must stop working after logout");
});

test("permission: a user with CUSTOMER.VIEW can list customers", async () => {
  const token = await signIn("viewer");
  const r = await call("GET", "/customers", token);
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body));
});

test("permission: a user without CUSTOMER.CREATE is refused (403) and the denial is logged", async () => {
  const token = await signIn("viewer");
  const r = await call("POST", "/customers", token, { code: "C-DENIED", name: "Should not exist" });
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "FORBIDDEN");

  const denial = await db.query(
    `SELECT action, user_id, reason FROM audit_log
      WHERE action='DENY' AND user_id=$1 AND reason='CUSTOMER.CREATE'`,
    [viewerId],
  );
  assert.ok(denial.rowCount && denial.rowCount >= 1, "denial must be written to the audit log");

  const created = await db.query(`SELECT 1 FROM customer WHERE code='C-DENIED'`);
  assert.equal(created.rowCount, 0, "a refused create must not change data");
});

test("permission: a user with no roles cannot list customers (403)", async () => {
  const token = await signIn("norole");
  const r = await call("GET", "/customers", token);
  assert.equal(r.status, 403);
  assert.ok(noRoleId);
});

test("create: an authorised user creates a customer; the audit row records that user", async () => {
  const token = await signIn("clerk");
  const r = await call("POST", "/customers", token, { code: "C-100", name: "Customer One" });
  assert.equal(r.status, 201);
  assert.equal(r.body.code, "C-100");

  const audit = await db.query(
    `SELECT action, user_id, after_json->>'name' AS name FROM audit_log
      WHERE entity_type='customer' AND entity_id=$1`,
    [r.body.customer_id],
  );
  assert.equal(audit.rowCount, 1);
  assert.equal(audit.rows[0].action, "CREATE");
  assert.equal(audit.rows[0].user_id, clerkId);
  assert.equal(audit.rows[0].name, "Customer One");
});

test("create: duplicate customer code is refused with 409", async () => {
  const token = await signIn("clerk");
  const r = await call("POST", "/customers", token, { code: "C-100", name: "Again" });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "DUPLICATE");
});

test("create: missing name is refused with 400 and nothing is written", async () => {
  const token = await signIn("clerk");
  const r = await call("POST", "/customers", token, { code: "C-200", name: "   " });
  assert.equal(r.status, 400);
  const row = await db.query(`SELECT 1 FROM customer WHERE code='C-200'`);
  assert.equal(row.rowCount, 0);
});

test("create: invalid JSON is refused with 400", async () => {
  const token = await signIn("clerk");
  const res = await fetch(base + "/customers", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: "{not json",
  });
  assert.equal(res.status, 400);
});

test("sessions: a deactivated user can no longer sign in", async () => {
  await db.query(`UPDATE app_user SET is_active=false WHERE user_id=$1`, [viewerId]);
  const r = await call("POST", "/auth/login", undefined, { company: companyCode, username: "viewer", password: PASSWORD });
  assert.equal(r.status, 401);
  await db.query(`UPDATE app_user SET is_active=true WHERE user_id=$1`, [viewerId]);
});

test("security: the stored session holds a hash, not the token", async () => {
  const token = await signIn("clerk");
  const stored = await db.query(`SELECT token_hash FROM app_session ORDER BY created_at DESC LIMIT 1`);
  assert.notEqual(stored.rows[0].token_hash, token);
  assert.equal(stored.rows[0].token_hash.length, 64);
});

test("security: passwords are stored as scrypt hashes, never in clear", async () => {
  const row = await db.query(`SELECT password_hash FROM app_user WHERE username='clerk' AND company_id=(SELECT company_id FROM company WHERE code=$1)`, [companyCode]);
  assert.match(row.rows[0].password_hash, /^scrypt\$16384\$8\$1\$/);
  assert.ok(!row.rows[0].password_hash.includes(PASSWORD));
});

test("idempotency: a write without an Idempotency-Key is refused with 400, but login is exempt", async () => {
  const token = await signIn("clerk");
  const res = await fetch(base + "/customers", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ code: "NOKEY", name: "No key" }),
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, "IDEMPOTENCY_KEY_REQUIRED");
  const login = await fetch(base + "/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ company: companyCode, username: "clerk", password: PASSWORD }),
  });
  assert.notEqual(login.status, 400);
});
