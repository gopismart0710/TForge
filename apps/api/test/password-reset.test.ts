// Sign-in errors and password reset by administrator-issued code (real PostgreSQL and HTTP server).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const OLD_PASSWORD = "old-password-1234";
const NEW_PASSWORD = "new-password-5678";

let db: pg.Pool;
let server: Server;
let base: string;
let company: string;
let companyId: string;
let plantId: string;
let adminRoleId: string;
let plainRoleId: string;

async function call(method: string, path: string, body?: unknown, token?: string) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  // Business writes need an Idempotency-Key; sign-in and reset calls do not.
  if (method === "POST" && !path.startsWith("/auth/")) headers["idempotency-key"] = randomUUID();
  const res = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function makeUser(username: string, roleId: string | null): Promise<string> {
  const id = (await db.query(
    `INSERT INTO app_user (company_id, username, display_name, password_hash, email)
     VALUES ($1, $2, $3, $4, $5) RETURNING user_id`,
    [companyId, username, `${username} Name`, await hashPassword(OLD_PASSWORD), `${username}@example.com`],
  )).rows[0].user_id as string;
  if (roleId) {
    await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1, $2, $3)`, [id, roleId, plantId]);
  }
  return id;
}

async function signIn(username: string, password: string): Promise<string | undefined> {
  const r = await call("POST", "/auth/login", { company, username, password });
  return r.body?.token as string | undefined;
}

/** Asks for a reset as the given user, then returns the open request id from the admin's list. */
async function requestReset(username: string, adminToken: string): Promise<string> {
  const r = await call("POST", "/auth/forgot-password", { company, username });
  assert.equal(r.status, 200);
  const list = await call("GET", "/reset-requests", undefined, adminToken);
  const row = list.body.find((x: { username: string }) => x.username === username);
  assert.ok(row, `an open request exists for ${username}`);
  return row.reset_id as string;
}

async function issueCode(resetId: string, adminToken: string): Promise<string> {
  const r = await call("POST", `/reset-requests/${resetId}/code`, undefined, adminToken);
  assert.equal(r.status, 200);
  return r.body.code as string;
}

let adminToken: string;
let plainToken: string;

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 5 });
  const tag = randomUUID().slice(0, 8);
  company = `RST-${tag}`;
  companyId = (await db.query(
    `INSERT INTO company (code, name, state_code) VALUES ($1, 'Reset Co', '33') RETURNING company_id`,
    [company],
  )).rows[0].company_id as string;
  plantId = (await db.query(
    `INSERT INTO plant (company_id, code, name, state_code) VALUES ($1, 'P1', 'Plant', '33') RETURNING plant_id`,
    [companyId],
  )).rows[0].plant_id as string;
  adminRoleId = (await db.query(
    `INSERT INTO role (company_id, code, name) VALUES ($1, 'RESET-ADMIN', 'Reset admin') RETURNING role_id`, [companyId],
  )).rows[0].role_id as string;
  await db.query(
    `INSERT INTO role_permission (role_id, permission_id)
     SELECT $1, permission_id FROM permission WHERE code = 'USER.RESET_PASSWORD'`,
    [adminRoleId],
  );
  plainRoleId = (await db.query(
    `INSERT INTO role (company_id, code, name) VALUES ($1, 'CLERK', 'Clerk') RETURNING role_id`, [companyId],
  )).rows[0].role_id as string;

  await makeUser("admin", adminRoleId);
  await makeUser("plain", plainRoleId);
  await makeUser("alice", plainRoleId);
  await makeUser("bob", plainRoleId);
  await makeUser("carol", plainRoleId);
  await makeUser("dave", plainRoleId);
  await makeUser("erin", plainRoleId);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  adminToken = (await signIn("admin", OLD_PASSWORD)) as string;
  plainToken = (await signIn("plain", OLD_PASSWORD)) as string;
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

test("a reset request gives the same answer for a real and an unknown user name", async () => {
  const known = await call("POST", "/auth/forgot-password", { company, username: "alice" });
  const unknown = await call("POST", "/auth/forgot-password", { company, username: `nobody-${randomUUID().slice(0, 6)}` });
  assert.equal(known.status, 200);
  assert.equal(unknown.status, 200);
  assert.deepEqual(known.body, unknown.body);
  const open = (await db.query(
    `SELECT count(*)::int AS n FROM password_reset r JOIN app_user u USING (user_id)
      WHERE u.username = 'alice' AND r.status = 'REQUESTED' AND u.company_id = '${companyId}'`)).rows[0].n as number;
  assert.equal(open, 1, "one request is recorded for the real user");

  await call("POST", "/auth/forgot-password", { company, username: "alice" });
  const again = (await db.query(
    `SELECT count(*)::int AS n FROM password_reset r JOIN app_user u USING (user_id)
      WHERE u.username = 'alice' AND r.status = 'REQUESTED' AND u.company_id = '${companyId}'`)).rows[0].n as number;
  assert.equal(again, 1, "a repeat request does not open a second one");
});

test("the admin sees open requests without codes; other users cannot see them", async () => {
  const list = await call("GET", "/reset-requests", undefined, adminToken);
  assert.equal(list.status, 200);
  const alice = list.body.find((x: { username: string }) => x.username === "alice");
  assert.ok(alice);
  assert.equal(alice.code_hash, undefined);
  assert.equal((await call("GET", "/reset-requests", undefined, plainToken)).status, 403);
  assert.equal((await call("GET", "/reset-requests")).status, 401);
});

test("generating a code needs the reset permission and stores only a hash", async () => {
  const id = await requestReset("bob", adminToken);
  assert.equal((await call("POST", `/reset-requests/${id}/code`, undefined, plainToken)).status, 403);
  const r = await call("POST", `/reset-requests/${id}/code`, undefined, adminToken);
  assert.equal(r.status, 200);
  assert.match(r.body.code, /^\d{6}$/);
  assert.equal(r.body.username, "bob");
  const row = (await db.query(`SELECT code_hash FROM password_reset WHERE reset_id = $1`, [id])).rows[0];
  assert.notEqual(row.code_hash, r.body.code, "the code itself is not stored");
});

test("a code for one user cannot reset another user", async () => {
  const idCarol = await requestReset("carol", adminToken);
  const idDave = await requestReset("dave", adminToken);
  const carolCode = await issueCode(idCarol, adminToken);
  await issueCode(idDave, adminToken);

  const wrong = await call("POST", "/auth/reset-password", { company, username: "dave", code: carolCode, password: NEW_PASSWORD });
  assert.equal(wrong.status, 400);
  assert.equal(wrong.body.code, "RESET_INVALID");
  assert.ok(await signIn("dave", OLD_PASSWORD), "dave's password was not changed");

  const right = await call("POST", "/auth/reset-password", { company, username: "carol", code: carolCode, password: NEW_PASSWORD });
  assert.equal(right.status, 200);
  assert.ok(await signIn("carol", NEW_PASSWORD));
});

test("five wrong codes lock the request; the right code then fails", async () => {
  const id = await requestReset("erin", adminToken);
  const good = await issueCode(id, adminToken);
  const wrong = good === "000000" ? "111111" : "000000";
  for (let i = 0; i < 5; i++) {
    const r = await call("POST", "/auth/reset-password", { company, username: "erin", code: wrong, password: NEW_PASSWORD });
    assert.equal(r.body.code, "RESET_INVALID");
  }
  const locked = await call("POST", "/auth/reset-password", { company, username: "erin", code: good, password: NEW_PASSWORD });
  assert.equal(locked.status, 400);
  assert.equal(locked.body.code, "RESET_INVALID");
  assert.ok(await signIn("erin", OLD_PASSWORD), "erin's password was not changed");
});

test("a correct code sets the password once and signs out open sessions", async () => {
  const id = await requestReset("alice", adminToken);
  const token = await signIn("alice", OLD_PASSWORD);
  assert.ok(token, "alice has a session before the reset");
  const openSessions = async () => (await db.query(
    `SELECT count(*)::int AS n FROM app_session s JOIN app_user u USING (user_id)
      WHERE u.username = 'alice' AND s.revoked_at IS NULL AND s.expires_at > now() AND u.company_id = '${companyId}'`)).rows[0].n as number;
  assert.ok((await openSessions()) >= 1);
  const code = await issueCode(id, adminToken);

  const ok = await call("POST", "/auth/reset-password", { company, username: "alice", code, password: NEW_PASSWORD });
  assert.equal(ok.status, 200);
  assert.equal(await openSessions(), 0, "every session opened before the reset is signed out");
  assert.equal(await signIn("alice", OLD_PASSWORD), undefined, "old password refused");
  assert.ok(await signIn("alice", NEW_PASSWORD), "new password works");

  const reuse = await call("POST", "/auth/reset-password", { company, username: "alice", code, password: "third-password-4321" });
  assert.equal(reuse.body.code, "RESET_INVALID");
});

test("an expired code is refused", async () => {
  const id = await requestReset("dave", adminToken);
  const code = await issueCode(id, adminToken);
  await db.query(`UPDATE password_reset SET code_expires_at = now() - interval '1 minute' WHERE reset_id = $1`, [id]);
  const r = await call("POST", "/auth/reset-password", { company, username: "dave", code, password: NEW_PASSWORD });
  assert.equal(r.body.code, "RESET_INVALID");
});

test("issuing a new code cancels the earlier one", async () => {
  const id = await requestReset("bob", adminToken);
  const first = await issueCode(id, adminToken);
  const second = await issueCode(id, adminToken);
  if (first !== second) {
    const old = await call("POST", "/auth/reset-password", { company, username: "bob", code: first, password: NEW_PASSWORD });
    assert.equal(old.body.code, "RESET_INVALID");
  }
  const now = await call("POST", "/auth/reset-password", { company, username: "bob", code: second, password: NEW_PASSWORD });
  assert.equal(now.status, 200);
});

test("bad input is refused with a clear code", async () => {
  const short = await call("POST", "/auth/reset-password", { company, username: "bob", code: "123456", password: "short" });
  assert.equal(short.body.code, "VALIDATION");
  const notDigits = await call("POST", "/auth/reset-password", { company, username: "bob", code: "12ab", password: NEW_PASSWORD });
  assert.equal(notDigits.body.code, "RESET_INVALID");
  const missing = await call("POST", "/auth/forgot-password", { company, username: "" });
  assert.equal(missing.body.code, "VALIDATION");
});

test("the company code is matched whatever its capitals", async () => {
  const lower = await call("POST", "/auth/login", { company: company.toLowerCase(), username: "admin", password: "not-the-password" });
  assert.equal(lower.body.code, "INVALID_LOGIN", "wrong password is still refused, but the company is found");
  const req = await call("POST", "/auth/forgot-password", { company: company.toLowerCase(), username: "carol" });
  assert.equal(req.status, 200);
  const open = (await db.query(
    `SELECT count(*)::int AS n FROM password_reset r JOIN app_user u USING (user_id)
      WHERE u.username = 'carol' AND r.status = 'REQUESTED' AND u.company_id = '${companyId}'`)).rows[0].n as number;
  assert.equal(open, 1, "a lower-case company code still creates the request");
});
