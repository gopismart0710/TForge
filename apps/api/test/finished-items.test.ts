// Customer order lines list finished goods only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { seedDemo, type DemoLogin } from "../../../scripts/seed-demo.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const CODE = `DEMO-F${randomUUID().slice(0, 6)}`;
let db: pg.Pool;
let server: Server;
let base: string;
let sales: string;

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const seeded = await seedDemo(db, CODE);
  const l = (seeded.logins as DemoLogin[]).find((x) => x.username === "sales")!;
  const r = await fetch(base + "/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ company: CODE, username: l.username, password: l.password }) });
  sales = (await r.json()).token as string;
});

after(async () => {
  server?.close();
  await db?.end();
});

test("the finished-goods list has finished goods and no raw materials", async () => {
  const res = await fetch(base + "/items/finished", { headers: { authorization: `Bearer ${sales}` } });
  assert.equal(res.status, 200, await res.clone().text());
  const codes = ((await res.json()) as { code: string }[]).map((i) => i.code);
  assert.ok(codes.includes("HV-100"), `expected HV-100 in ${codes}`);
  assert.ok(codes.includes("GB-20"), `expected GB-20 in ${codes}`);
  assert.ok(!codes.includes("STL-ROD"), "raw material STL-ROD must not be listed");
  assert.ok(!codes.includes("BRG-6204"), "raw material BRG-6204 must not be listed");
});

test("the component list has raw materials and no finished goods", async () => {
  const res = await fetch(base + "/items/components", { headers: { authorization: `Bearer ${sales}` } });
  assert.equal(res.status, 200, await res.clone().text());
  const codes = ((await res.json()) as { code: string }[]).map((i) => i.code);
  assert.ok(codes.includes("STL-ROD"), `expected STL-ROD in ${codes}`);
  assert.ok(codes.includes("BRG-6204"), `expected BRG-6204 in ${codes}`);
  assert.ok(!codes.includes("HV-100"), "finished good HV-100 must not be a component");
  assert.ok(!codes.includes("GB-20"), "finished good GB-20 must not be a component");
});
