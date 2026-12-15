// Company tracking setting: NONE by default; BATCH, SERIAL or BOTH may be chosen by an admin; other values are refused.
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
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const code = `TRK-${randomUUID().slice(0, 6)}`;
  const company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Tracking Co','33') RETURNING company_id`, [code])).rows[0].company_id;
  const role = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'ADMIN','Admin') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN ('COMPANY.VIEW','COMPANY.EDIT')`, [role]);
  const plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  const user = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'admin','Admin',$2) RETURNING user_id`, [company, await hashPassword(PASSWORD)])).rows[0].user_id;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [user, role, plant]);
  token = (await call("POST", "/auth/login", undefined, { company: code, username: "admin", password: PASSWORD })).body.token;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("a new company is set to neither batch nor serial tracking", async () => {
  const r = await call("GET", "/company", token);
  assert.equal(r.status, 200);
  assert.equal(r.body.tracking_mode, "NONE");
});

test("the admin can choose batch, serial or both", async () => {
  for (const mode of ["BATCH", "SERIAL", "BOTH"]) {
    const r = await call("PATCH", "/company", token, { tracking_mode: mode });
    assert.equal(r.status, 200, mode);
    const back = await call("GET", "/company", token);
    assert.equal(back.body.tracking_mode, mode);
  }
});

test("any other tracking value is refused", async () => {
  const r = await call("PATCH", "/company", token, { tracking_mode: "SOMETIMES" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "VALIDATION");
});
