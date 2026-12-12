// Sign-in errors, forgot password and reset password (real PostgreSQL and HTTP server).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword, tokenHash } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const OLD_PASSWORD = "old-password-1234";
const NEW_PASSWORD = "new-password-5678";

let db: pg.Pool;
let server: Server;
let base: string;
let company: string;
let email: string;
let userId: string;

async function call(method: string, path: string, body?: unknown, token?: string) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 5 });
  const tag = randomUUID().slice(0, 8);
  company = `RST-${tag}`;
  email = `user-${tag}@example.com`;
  const co = (await db.query(
    `INSERT INTO company (code, name, state_code) VALUES ($1, 'Reset Co', '33') RETURNING company_id`,
    [company],
  )).rows[0].company_id as string;
  userId = (await db.query(
    `INSERT INTO app_user (company_id, username, display_name, password_hash, email)
     VALUES ($1, 'admin', 'Admin', $2, $3) RETURNING user_id`,
    [co, await hashPassword(OLD_PASSWORD), email],
  )).rows[0].user_id as string;

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("a wrong password gives INVALID_LOGIN with a clear message", async () => {
  const r = await call("POST", "/auth/login", { company, username: "admin", password: "not-the-password" });
  assert.equal(r.status, 401);
  assert.equal(r.body.code, "INVALID_LOGIN");
  assert.equal(r.body.message, "Company code, user name or password is wrong.");
});

test("forgot password answers the same whether or not the account exists", async () => {
  const known = await call("POST", "/auth/forgot-password", { company, email });
  const unknown = await call("POST", "/auth/forgot-password", { company, email: `nobody-${randomUUID()}@example.com` });
  assert.equal(known.status, 200);
  assert.equal(unknown.status, 200);
  assert.deepEqual(known.body, unknown.body);
  const unknownRows = (await db.query(
    `SELECT 1 FROM password_reset WHERE user_id = $1 AND used_at IS NULL`, [userId])).rowCount;
  assert.equal(unknownRows, 1, "a link is recorded only for the known account");
});

test("forgot password needs a company code and an email", async () => {
  const r = await call("POST", "/auth/forgot-password", { company: "", email });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "VALIDATION");
});

test("a valid reset link sets the new password once, then cannot be reused", async () => {
  const token = randomBytes(32).toString("base64url");
  await db.query(
    `INSERT INTO password_reset (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '30 minutes')`,
    [tokenHash(token), userId],
  );

  const ok = await call("POST", "/auth/reset-password", { token, password: NEW_PASSWORD });
  assert.equal(ok.status, 200);

  const oldLogin = await call("POST", "/auth/login", { company, username: "admin", password: OLD_PASSWORD });
  assert.equal(oldLogin.status, 401);
  const newLogin = await call("POST", "/auth/login", { company, username: "admin", password: NEW_PASSWORD });
  assert.equal(newLogin.status, 200);

  const again = await call("POST", "/auth/reset-password", { token, password: "another-password-9999" });
  assert.equal(again.status, 400);
  assert.equal(again.body.code, "RESET_INVALID");
});

test("an expired reset link is refused", async () => {
  const token = randomBytes(32).toString("base64url");
  await db.query(
    `INSERT INTO password_reset (token_hash, user_id, expires_at) VALUES ($1, $2, now() - interval '1 minute')`,
    [tokenHash(token), userId],
  );
  const r = await call("POST", "/auth/reset-password", { token, password: NEW_PASSWORD });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "RESET_INVALID");
});

test("a reset signs out sessions that were already open", async () => {
  const signedIn = await call("POST", "/auth/login", { company, username: "admin", password: NEW_PASSWORD });
  assert.equal(signedIn.status, 200);
  const activeBefore = (await db.query(
    `SELECT count(*)::int AS n FROM app_session WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()`,
    [userId])).rows[0].n as number;
  assert.ok(activeBefore >= 1, "a session is open before the reset");

  const reset = randomBytes(32).toString("base64url");
  await db.query(
    `INSERT INTO password_reset (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '30 minutes')`,
    [tokenHash(reset), userId],
  );
  assert.equal((await call("POST", "/auth/reset-password", { token: reset, password: "third-password-4321" })).status, 200);

  const activeAfter = (await db.query(
    `SELECT count(*)::int AS n FROM app_session WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > now()`,
    [userId])).rows[0].n as number;
  assert.equal(activeAfter, 0, "every open session is signed out");
});

test("a new password must be at least 12 characters", async () => {
  const r = await call("POST", "/auth/reset-password", { token: "anything", password: "short" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "VALIDATION");
});
