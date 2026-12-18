// Processes are visible to every signed-in user; only creating a process needs OPERATION.CREATE.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { seedDemo } from "../../../scripts/seed-demo.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const CODE = `DEMO-O${randomUUID().slice(0, 6)}`;
const PASSWORD = "Test-pass-123";
let db: pg.Pool;
let server: Server;
let base: string;
let token: string;

async function call(method: string, path: string, t?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}), ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const seeded = await seedDemo(db, CODE);
  // A planner-style role with plant access but no process rights at all.
  const roleId = (await db.query(
    `INSERT INTO role (company_id, code, name) VALUES ($1, 'PLAN_NOPROC', 'Planner without process rights') RETURNING role_id`,
    [seeded.companyId])).rows[0].role_id as string;
  const { hashPassword } = await import("../../../packages/auth/src/auth.ts");
  const uid = (await db.query(
    `INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,'noproc','No process rights',$2) RETURNING user_id`,
    [seeded.companyId, await hashPassword(PASSWORD)])).rows[0].user_id as string;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [uid, roleId, seeded.plantId]);
  const r = await call("POST", "/auth/login", undefined, { company: CODE, username: "noproc", password: PASSWORD });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  token = r.body.token as string;
  await db.query(`INSERT INTO operation (company_id, code, name) VALUES ($1, 'MCH', 'Machining')`, [seeded.companyId]);
});

after(async () => {
  server?.close();
  await db?.end();
});

test("a user with no process rights can see the existing processes", async () => {
  const r = await call("GET", "/operations", token);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const codes = r.body.map((o: { code: string }) => o.code);
  assert.ok(codes.includes("MCH"), `expected MCH in ${JSON.stringify(codes)}`);
});

test("a user with no process rights cannot create a process", async () => {
  const r = await call("POST", "/operations", token, { code: "XYZ", name: "Not allowed", is_active: true });
  assert.equal(r.status, 403, JSON.stringify(r.body));
});
