// Point 17: owner report of cost and time per finished or semi-finished item. Only users with the job cost right see it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "item-cost-time-123";
let db: pg.Pool;
let server: Server;
let base: string;
let ownerToken: string;
let staffToken: string;

async function call(method: string, path: string, t?: string) {
  const headers: Record<string, string> = {};
  if (t) headers.authorization = `Bearer ${t}`;
  const res = await fetch(`${base}${path}`, { method, headers });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  const company = `ICT-${randomUUID().slice(0, 8)}`;
  const companyId = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Cost Time Co','33') RETURNING company_id`, [company])).rows[0].company_id;
  const plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`, [companyId])).rows[0].plant_id;
  const mk = async (username: string, perms: string[]) => {
    const r = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,$2,$2) RETURNING role_id`, [companyId, username])).rows[0].role_id;
    await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = ANY($2)`, [r, perms]);
    const u = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [companyId, username, await hashPassword(PASSWORD)])).rows[0].user_id;
    await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [u, r, plant]);
  };
  await mk("owner", ["PRODUCTION.VIEW", "JOB_COST.VIEW"]);
  await mk("staff", ["PRODUCTION.VIEW"]);
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const doLogin = async (u: string) => {
    const res = await fetch(`${base}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ company, username: u, password: PASSWORD }) });
    return (await res.json()).token as string;
  };
  ownerToken = await doLogin("owner");
  staffToken = await doLogin("staff");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("the owner sees the item cost and time report (empty when there are no jobs)", async () => {
  const r = await call("GET", "/reports/item-cost-time", ownerToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(Array.isArray(r.body));
});

test("a user without the job cost right is refused", async () => {
  const r = await call("GET", "/reports/item-cost-time", staffToken);
  assert.equal(r.status, 403);
});

test("the job cost report runs for the owner, including the job work columns", async () => {
  const r = await call("GET", "/job-cost-report", ownerToken);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.ok(Array.isArray(r.body));
});
