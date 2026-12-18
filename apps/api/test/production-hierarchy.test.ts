// Production order hierarchy: one order holds its job cards, issues, recorded output, material returns and
// financial report. Short close needs a reason and a remark; leftover material goes to a return request that
// the store confirms. Live orders are listed by plant. The financial report is for users with REPORT.FINANCIAL.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { seedDemo, type DemoLogin } from "../../../scripts/seed-demo.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const CODE = `DEMO-H${randomUUID().slice(0, 6)}`;
let db: pg.Pool;
let server: Server;
let base: string;
let companyId: string;
let plantId: string;
let rawStore: string;
let wipStore: string;
let fgStore: string;
let bomVersion: string;
let steel: string;
let bearing: string;
let tokens: Record<string, string>;

async function call(method: string, path: string, t?: string, body?: unknown) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(t ? { authorization: `Bearer ${t}` } : {}), ...(method === "POST" || method === "PUT" ? { "idempotency-key": randomUUID() } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}


// Production orders are created SUBMITTED and need an approver; these planning tests check planning, so approve in the database.
async function createOrder(token: string, body: unknown) {
  const r = await call("POST", "/production-orders", token, body);
  if (r.status === 201) await db.query(`UPDATE production_order SET status = 'APPROVED' WHERE production_order_id = $1`, [r.body.production_order_id]);
  return r;
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const seeded = await seedDemo(db, CODE);
  assert.ok(seeded, "demo company seeded");
  companyId = seeded.companyId;
  plantId = seeded.plantId;
  rawStore = seeded.rawStore;
  wipStore = seeded.wipStore;
  fgStore = seeded.fgStore;
  bomVersion = (await db.query(`SELECT bv.bom_version_id FROM bom_version bv JOIN bom_header bh USING (bom_id) JOIN item i ON i.item_id = bh.parent_item_id WHERE i.code = 'HV-100' AND bh.company_id = $1`, [companyId])).rows[0].bom_version_id;
  steel = (await db.query(`SELECT item_id FROM item WHERE company_id = $1 AND code = 'STL-ROD'`, [companyId])).rows[0].item_id;
  bearing = (await db.query(`SELECT item_id FROM item WHERE company_id = $1 AND code = 'BRG-6204'`, [companyId])).rows[0].item_id;
  tokens = {};
  for (const l of seeded.logins as DemoLogin[]) {
    const r = await call("POST", "/auth/login", undefined, { company: CODE, username: l.username, password: l.password });
    assert.equal(r.status, 200, `login ${l.username}`);
    tokens[l.username] = r.body.token as string;
  }
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

let orderId = "";
let jobId = "";

async function stockOf(warehouse: string, item: string): Promise<string> {
  const r = await db.query(`SELECT COALESCE((SELECT on_hand_qty FROM stock_balance WHERE warehouse_id = $1 AND item_id = $2), 0)::text AS q`, [warehouse, item]);
  return r.rows[0].q as string;
}

test("production: order, job card, start, issue material, record 9 of 10 good", async () => {
  const t = tokens.production;
  const today = (await db.query(`SELECT CURRENT_DATE::text AS d`)).rows[0].d as string;
  const po = await createOrder(t, { bom_version_id: bomVersion, plant_id: plantId, qty: "10", doc_date: today });
  assert.equal(po.status, 201, JSON.stringify(po.body));
  orderId = po.body.production_order_id;
  const approve = await call("GET", "/production-orders", t);
  assert.equal(approve.status, 200);
  const jc = await call("POST", "/job-cards", t, { production_order_id: orderId, qty: "10" });
  assert.equal(jc.status, 201, JSON.stringify(jc.body));
  jobId = jc.body.job_card_id;
  assert.equal((await call("POST", `/job-cards/${jobId}/release`, t)).status, 200);
  assert.equal((await call("POST", `/job-cards/${jobId}/entries`, t, { entry_type: "START" })).status, 201);
  assert.equal((await call("POST", `/job-cards/${jobId}/issues`, t, { raw_warehouse_id: rawStore, wip_warehouse_id: wipStore, item_id: steel, qty: "20" })).status, 201);
  assert.equal((await call("POST", `/job-cards/${jobId}/issues`, t, { raw_warehouse_id: rawStore, wip_warehouse_id: wipStore, item_id: bearing, qty: "10" })).status, 201);

  // Record 9 good with a remark.
  const out = await call("POST", `/job-cards/${jobId}/outputs`, t, { output_type: "PRODUCED", qty: "9", wip_warehouse_id: wipStore, fg_warehouse_id: fgStore, remark: "one valve short, bearing fitting" });
  assert.equal(out.status, 201, JSON.stringify(out.body));
  const detail = await call("GET", `/production-orders/${orderId}/detail`, t);
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.recorded.length, 1);
  assert.equal(detail.body.recorded[0].remark, "one valve short, bearing fitting");
  assert.equal(detail.body.job_cards.length, 1);
  assert.equal(detail.body.materials.length, 2);
});

test("over-production is refused: 9 good is recorded, so 2 more cannot be recorded against 10", async () => {
  const t = tokens.production;
  const r = await call("POST", `/job-cards/${jobId}/outputs`, t, { output_type: "PRODUCED", qty: "2", wip_warehouse_id: wipStore, fg_warehouse_id: fgStore });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.match(JSON.stringify(r.body), /OVER_PRODUCED|pending/);
});

test("closing is blocked while the job card is still open", async () => {
  const r = await call("POST", `/production-orders/${orderId}/close`, tokens.production, { reason_code: "SHORT_MATERIAL", remark: "x" });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.equal(r.body.code, "BUSINESS_RULE");
});

test("short close needs a reason and a remark", async () => {
  const t = tokens.production;
  assert.equal((await call("POST", `/job-cards/${jobId}/entries`, t, { entry_type: "COMPLETE" })).status, 201);
  const noReason = await call("POST", `/production-orders/${orderId}/close`, t, { remark: "1 short" });
  assert.equal(noReason.status, 400);
  assert.equal(noReason.body.code, "REASON_REQUIRED");
  const noRemark = await call("POST", `/production-orders/${orderId}/close`, t, { reason_code: "SHORT_MATERIAL", remark: "  " });
  assert.equal(noRemark.status, 400);
  assert.equal(noRemark.body.code, "REASON_REQUIRED");
});

test("short close: order closed at 9 of 10, leftover material goes to a return request", async () => {
  const t = tokens.production;
  const r = await call("POST", `/production-orders/${orderId}/close`, t, { reason_code: "SHORT_MATERIAL", remark: "one valve short, bearing fitting" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.status, "CLOSED");
  assert.equal(r.body.produced_qty, "9.000");
  assert.equal(r.body.material_return_requests, 1);

  const detail = await call("GET", `/production-orders/${orderId}/detail`, t);
  assert.equal(detail.body.order.status, "CLOSED");
  assert.equal(detail.body.order.close_reason, "SHORT_MATERIAL");
  assert.equal(detail.body.returns.length, 1);
  assert.equal(detail.body.returns[0].status, "PENDING");
  // 9 valves used 18 rods and 9 bearings, so 2 rods and 1 bearing are left at the shop floor.
  const lines = detail.body.returns[0].lines as { item_code: string; qty: string }[];
  const rods = lines.find((l) => l.item_code === "STL-ROD");
  const brg = lines.find((l) => l.item_code === "BRG-6204");
  assert.equal(rods?.qty, "2.000");
  assert.equal(brg?.qty, "1.000");
});

test("a short order is no longer live", async () => {
  const r = await call("GET", "/dashboard/live-orders", tokens.owner);
  assert.equal(r.status, 200);
  const plant = r.body.find((p: { plant_id: string }) => p.plant_id === plantId);
  const live = plant ? plant.orders.map((o: { production_order_id: string }) => o.production_order_id) : [];
  assert.ok(!live.includes(orderId));
});

test("store confirms the return: material goes back to the raw store", async () => {
  const returnId = (await db.query(`SELECT return_request_id FROM material_return_request WHERE production_order_id = $1`, [orderId])).rows[0].return_request_id;
  const before = await stockOf(rawStore, steel);
  // The production planner cannot confirm a return.
  const denied = await call("POST", `/material-return-requests/${returnId}/confirm`, tokens.production, { raw_warehouse_id: rawStore, wip_warehouse_id: wipStore });
  assert.equal(denied.status, 403);
  const ok = await call("POST", `/material-return-requests/${returnId}/confirm`, tokens.store, { raw_warehouse_id: rawStore, wip_warehouse_id: wipStore });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.status, "POSTED");
  const after = await stockOf(rawStore, steel);
  assert.equal(Number(after) - Number(before), 2);
  // Confirming twice is refused.
  const again = await call("POST", `/material-return-requests/${returnId}/confirm`, tokens.store, { raw_warehouse_id: rawStore, wip_warehouse_id: wipStore });
  assert.equal(again.status, 400);
});

test("financial report: owner sees it, production planner and store keeper do not", async () => {
  const fin = await call("GET", `/production-orders/${orderId}/financial`, tokens.owner);
  assert.equal(fin.status, 200, JSON.stringify(fin.body));
  // Consumed: 9 valves x (2 rods x 80 + 1 bearing x 150) = 9 x 310 = 2790.
  assert.equal(fin.body.order.material_consumed, "2790.00");
  assert.equal(fin.body.order.good_qty, "9.000");
  assert.equal(fin.body.jobs.length, 1);
  assert.equal((await call("GET", `/production-orders/${orderId}/financial`, tokens.production)).status, 403);
  assert.equal((await call("GET", `/production-orders/${orderId}/financial`, tokens.store)).status, 403);
});

test("roles: owner keeps every right; store keeper cannot manage roles", async () => {
  const roles = await call("GET", "/roles", tokens.owner);
  assert.equal(roles.status, 200);
  const owner = roles.body.roles.find((r: { code: string }) => r.code === "OWNER");
  const put = await call("PUT", `/roles/${owner.role_id}/permissions`, tokens.owner, { permissions: [] });
  assert.equal(put.status, 400);
  assert.equal((await call("GET", "/roles", tokens.store)).status, 403);
  const store = roles.body.roles.find((r: { code: string }) => r.code === "STORE");
  // Admin can give the store keeper the financial report.
  const grant = await call("PUT", `/roles/${store.role_id}/permissions`, tokens.owner,
    { permissions: [...store.permissions, "REPORT.FINANCIAL"] });
  assert.equal(grant.status, 200, JSON.stringify(grant.body));
  assert.equal((await call("GET", `/production-orders/${orderId}/financial`, tokens.store)).status, 200);
});

test("remark reasons: admin can add one; production planner cannot", async () => {
  assert.equal((await call("POST", "/remark-reasons", tokens.production, { code: "TOOL_WEAR", label: "Tool wear" })).status, 403);
  const add = await call("POST", "/remark-reasons", tokens.owner, { code: "tool wear", label: "Tool wear" });
  assert.equal(add.status, 201, JSON.stringify(add.body));
  assert.equal(add.body.code, "TOOL_WEAR");
});

test("production planner's auth profile lists the production permissions", async () => {
  const me = await call("GET", "/auth/me", tokens.production);
  assert.equal(me.status, 200);
  assert.ok(me.body.permissions.includes("PRODUCTION.CLOSE"));
  assert.ok(!me.body.permissions.includes("REPORT.FINANCIAL"));
});
