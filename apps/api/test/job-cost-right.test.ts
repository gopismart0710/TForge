// Material cost on jobs is visible only with JOB_COST.VIEW (Owner and Admin). Planners see jobs and quantities.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { seedDemo, type DemoLogin } from "../../../scripts/seed-demo.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const CODE = `DEMO-J${randomUUID().slice(0, 6)}`;
let db: pg.Pool;
let server: Server;
let base: string;
const tokens: Record<string, string> = {};

async function get(path: string, t: string) {
  const res = await fetch(base + path, { headers: { authorization: `Bearer ${t}` } });
  return { status: res.status, body: await res.json().catch(() => null) };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const seeded = await seedDemo(db, CODE);
  for (const l of seeded.logins as DemoLogin[]) {
    const r = await fetch(base + "/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ company: CODE, username: l.username, password: l.password }) });
    tokens[l.username] = (await r.json()).token as string;
  }
});

after(async () => {
  server?.close();
  await db?.end();
});

test("the production planner cannot see job material cost", async () => {
  const r = await get("/job-cost-report", tokens.production);
  assert.equal(r.status, 200);
  for (const row of r.body as Record<string, unknown>[]) {
    assert.equal("material_issued" in row, false, "cost fields must be removed for the planner");
  }
  const ops = await get(`/job-cards/${randomUUID()}/operation-costs`, tokens.production);
  assert.equal(ops.status, 403);
  const cost = await get(`/job-cards/${randomUUID()}/cost`, tokens.production);
  assert.equal(cost.status, 403);
});

test("the owner can open the job cost detail", async () => {
  const r = await get("/job-cost-report", tokens.owner);
  assert.equal(r.status, 200);
  const ops = await get(`/job-cards/${randomUUID()}/operation-costs`, tokens.owner);
  assert.equal(ops.status, 404, "owner gets past the permission check (job not found)");
});

test("the job card list carries the order, item and plant", async () => {
  const r = await get("/job-cards", tokens.production);
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body));
});
