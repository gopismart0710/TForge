// Routes per finished product: ordered steps, each with a process, a plant, materials and an output item.
// A planner picks a route on a production order. The planning check warns about shortages; it never blocks.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { seedDemo, type DemoLogin } from "../../../scripts/seed-demo.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const CODE = `DEMO-R${randomUUID().slice(0, 6)}`;
const TODAY = "2026-12-17";
let db: pg.Pool;
let server: Server;
let base: string;
let companyId: string;
let plantU1: string;
let plantU2: string;
let hvItem: string;
let rodItem: string;
let brgItem: string;
let opMachining: string;
let opAssembly: string;
let tokens: Record<string, string>;
let routeId: string;

async function call(method: string, path: string, t?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}), ...(method === "POST" || method === "PUT" ? { "idempotency-key": randomUUID() } : {}) },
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
  companyId = seeded.companyId;
  plantU1 = seeded.plantId;
  plantU2 = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1, 'U2', 'Unit 2 (test)', '33') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
  hvItem = (await db.query(`SELECT item_id FROM item WHERE company_id = $1 AND code = 'HV-100'`, [companyId])).rows[0].item_id;
  rodItem = (await db.query(`SELECT item_id FROM item WHERE company_id = $1 AND code = 'STL-ROD'`, [companyId])).rows[0].item_id;
  brgItem = (await db.query(`SELECT item_id FROM item WHERE company_id = $1 AND code = 'BRG-6204'`, [companyId])).rows[0].item_id;
  opMachining = (await db.query(`INSERT INTO operation (company_id, code, name) VALUES ($1, 'MCH', 'Machining') RETURNING operation_id`, [companyId])).rows[0].operation_id;
  opAssembly = (await db.query(`INSERT INTO operation (company_id, code, name) VALUES ($1, 'ASM', 'Assembly') RETURNING operation_id`, [companyId])).rows[0].operation_id;
  tokens = {};
  for (const l of seeded.logins as DemoLogin[]) {
    const r = await call("POST", "/auth/login", undefined, { company: CODE, username: l.username, password: l.password });
    assert.equal(r.status, 200, `login ${l.username}`);
    tokens[l.username] = r.body.token as string;
  }
});

after(async () => {
  server?.close();
  await db?.end();
});

test("a route is created with ordered steps, each with its own plant and materials", async () => {
  const body = {
    item_id: hvItem, code: "R1", name: "Machine in U1, assemble in U2",
    steps: [
      { operation_id: opMachining, plant_id: plantU1, inputs: [{ component_item_id: rodItem, qty_per_unit: "2" }] },
      { operation_id: opAssembly, plant_id: plantU2, output_item_id: hvItem, inputs: [{ component_item_id: brgItem, qty_per_unit: "1" }] },
    ],
  };
  const denied = await call("POST", "/routes", tokens.store, body);
  assert.equal(denied.status, 403, "store keeper cannot create routes");
  const created = await call("POST", "/routes", tokens.owner, body);
  assert.equal(created.status, 201);
  routeId = created.body.route_id;
  assert.equal(created.body.steps.length, 2);
  assert.equal(created.body.steps[0].step_no, 1);
  assert.equal(created.body.steps[0].plant_code, "U1");
  assert.equal(created.body.steps[1].plant_code, "U2");
  assert.equal(created.body.steps[0].inputs[0].component_code, "STL-ROD");
  assert.equal(created.body.steps[0].inputs[0].qty_per_unit, "2.000000");
  assert.ok(created.body.steps[0].inputs[0].uom_id, "unit taken from the material");
});

test("a route needs at least one step, and no material twice in one step", async () => {
  const none = await call("POST", "/routes", tokens.owner, { item_id: hvItem, code: "R0", name: "Empty", steps: [] });
  assert.equal(none.status, 400);
  assert.equal(none.body.code, "VALIDATION");
  const twice = await call("POST", "/routes", tokens.owner, {
    item_id: hvItem, code: "R9", name: "Twice",
    steps: [{ operation_id: opMachining, plant_id: plantU1, inputs: [
      { component_item_id: rodItem, qty_per_unit: "1" }, { component_item_id: rodItem, qty_per_unit: "1" }] }],
  });
  assert.equal(twice.status, 400);
});

test("routes can be listed and read in full", async () => {
  const list = await call("GET", "/routes", tokens.production);
  assert.equal(list.status, 200);
  assert.ok(list.body.some((r: { route_id: string; step_count: number }) => r.route_id === routeId && r.step_count === 2));
  const one = await call("GET", `/routes/${routeId}`, tokens.production);
  assert.equal(one.status, 200);
  assert.equal(one.body.steps[1].output_item_code, "HV-100");
});

test("planning check: enough material shows no shortage; too much shows a warning, not a block", async () => {
  const ok = await call("GET", `/routes/${routeId}/check/10`, tokens.production);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.steps[0].inputs[0].required, "20.000");
  assert.equal(ok.body.steps[0].inputs[0].short, Number(ok.body.steps[0].inputs[0].available) < 20);
  const big = await call("GET", `/routes/${routeId}/check/1000`, tokens.production);
  assert.equal(big.status, 200);
  const rod = big.body.steps[0].inputs[0];
  assert.equal(rod.required, "2000.000");
  assert.equal(rod.short, true);
  assert.ok(big.body.short_count >= 1);
});

test("a production order takes the route; a switched-off route is refused", async () => {
  const bv = (await db.query(`SELECT bv.bom_version_id FROM bom_version bv JOIN bom_header bh USING (bom_id) WHERE bh.parent_item_id = $1 AND bv.status = 'APPROVED'`, [hvItem])).rows[0].bom_version_id as string;
  const made = await call("POST", "/production-orders", tokens.production, { bom_version_id: bv, plant_id: plantU1, doc_date: TODAY, qty: "10", route_id: routeId });
  assert.equal(made.status, 201);
  const list = await call("GET", "/production-orders", tokens.production);
  const po = list.body.find((x: { doc_number: string }) => x.doc_number === made.body.doc_number);
  assert.equal(po.route_code, "R1");

  const off = await call("PUT", `/routes/${routeId}/active`, tokens.owner, { is_active: false });
  assert.equal(off.status, 200);
  const refused = await call("POST", "/production-orders", tokens.production, { bom_version_id: bv, plant_id: plantU1, doc_date: TODAY, qty: "5", route_id: routeId });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.code, "BUSINESS_RULE");
  await call("PUT", `/routes/${routeId}/active`, tokens.owner, { is_active: true });
});
