// Company settings and document numbering (migration 019). Real PostgreSQL and HTTP.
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
let companyId: string;
let plantId: string;
let fyId: string;
let adminToken: string;
let viewerToken: string;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const needsKey = method === "POST" || method === "PATCH";
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(needsKey ? { "idempotency-key": randomUUID() } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 8 });
  const tag = randomUUID().slice(0, 8);
  const code = `AD-${tag}`;
  companyId = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Admin Co','33') RETURNING company_id`, [code])).rows[0].company_id as string;
  plantId = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
  fyId = (await db.query(`INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [companyId])).rows[0].fy_id as string;

  const hash = await hashPassword(PASSWORD);
  const mkRole = async (c: string, perms: string[]) => {
    const r = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,$2,$2) RETURNING role_id`, [companyId, c])).rows[0].role_id as string;
    await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = ANY($2)`, [r, perms]);
    return r;
  };
  const adminRole = await mkRole("ADMIN", ["COMPANY.VIEW", "COMPANY.EDIT", "NUMBERING.VIEW", "NUMBERING.EDIT"]);
  const viewerRole = await mkRole("VIEWER", ["COMPANY.VIEW", "NUMBERING.VIEW"]);
  for (const [name, role] of [["admin", adminRole], ["viewer", viewerRole]] as const) {
    const u = (await db.query(`INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [companyId, name, hash])).rows[0].user_id as string;
    await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [u, role, plantId]);
  }

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  adminToken = (await call("POST", "/auth/login", undefined, { company: code, username: "admin", password: PASSWORD })).body.token;
  viewerToken = (await call("POST", "/auth/login", undefined, { company: code, username: "viewer", password: PASSWORD })).body.token;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("company: settings are read and amended, the change is audited, and the code is not editable", async () => {
  const before = await call("GET", "/company", adminToken);
  assert.equal(before.status, 200);
  assert.equal(before.body.rounding_mode, "PAISE");

  const r = await call("PATCH", "/company", adminToken, { name: "Admin Co Pvt Ltd", rounding_mode: "RUPEE", code: "HIJACK" });
  assert.equal(r.status, 200);
  assert.equal(r.body.name, "Admin Co Pvt Ltd");
  assert.equal(r.body.rounding_mode, "RUPEE");
  const row = (await db.query(`SELECT code FROM company WHERE company_id=$1`, [companyId])).rows[0];
  assert.notEqual(row.code, "HIJACK", "the code is not changed by an amendment");

  const audit = await db.query(`SELECT count(*)::int AS n FROM audit_log WHERE entity_type='company' AND entity_id=$1 AND action='UPDATE'`, [companyId]);
  assert.ok(audit.rows[0].n >= 1);
});

test("company: an invalid rounding rule and a viewer's change are refused", async () => {
  const bad = await call("PATCH", "/company", adminToken, { rounding_mode: "SOMETIMES" });
  assert.equal(bad.status, 400);
  const denied = await call("PATCH", "/company", viewerToken, { name: "Nope" });
  assert.equal(denied.status, 403);
});

test("numbering: a sequence can be set; the next document number uses the new prefix and value", async () => {
  const set = await call("POST", "/document-sequences", adminToken, { plant_id: plantId, fy_id: fyId, doc_type: "PO", prefix: "MIC", next_value: 10 });
  assert.equal(set.status, 200);
  assert.equal(Number(set.body.next_value), 10);
  const number = (await db.query(`SELECT next_doc_number($1,$2,$3,'PO') AS n`, [companyId, plantId, fyId])).rows[0].n as string;
  assert.equal(number, "MIC/2026-27/0010");
  const list = await call("GET", "/document-sequences", adminToken);
  const po = list.body.find((s: { doc_type: string }) => s.doc_type === "PO");
  assert.equal(po.prefix, "MIC");
  assert.equal(Number(po.next_value), 11);
});

test("numbering: the next value can never go backwards (NUMBER_RESET)", async () => {
  const back = await call("POST", "/document-sequences", adminToken, { plant_id: plantId, fy_id: fyId, doc_type: "PO", next_value: 3 });
  assert.equal(back.status, 400);
  assert.equal(back.body.code, "NUMBER_RESET");
  const list = await call("GET", "/document-sequences", adminToken);
  const po = list.body.find((s: { doc_type: string }) => s.doc_type === "PO");
  assert.equal(Number(po.next_value), 11, "the value is unchanged");
});

test("numbering: bad input and a plant or year from another company are refused; a viewer cannot change numbers", async () => {
  const badType = await call("POST", "/document-sequences", adminToken, { plant_id: plantId, fy_id: fyId, doc_type: "po-1" });
  assert.equal(badType.status, 400);
  const badPrefix = await call("POST", "/document-sequences", adminToken, { plant_id: plantId, fy_id: fyId, doc_type: "SI", prefix: "TOO-LONG-PREFIX" });
  assert.equal(badPrefix.status, 400);
  const otherCo = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Elsewhere','27') RETURNING company_id`, [`EL-${randomUUID().slice(0, 6)}`])).rows[0].company_id as string;
  const foreignPlant = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'X','X','27') RETURNING plant_id`, [otherCo])).rows[0].plant_id as string;
  const foreign = await call("POST", "/document-sequences", adminToken, { plant_id: foreignPlant, fy_id: fyId, doc_type: "SI" });
  assert.equal(foreign.status, 400);
  assert.equal(foreign.body.code, "REFERENCE");
  const denied = await call("POST", "/document-sequences", viewerToken, { plant_id: plantId, fy_id: fyId, doc_type: "SI" });
  assert.equal(denied.status, 403);
});
