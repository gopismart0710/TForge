// Role-based approval of BOM versions (migration 017). Real PostgreSQL and HTTP.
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
let companyCode: string;
let otherCompanyCode: string;
let creatorId: string;
let approverId: string;
let bomVersion: string;
let approverToken: string;
let creatorToken: string;
let viewerToken: string;
let outsiderToken: string;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "content-type": "application/json", ...(method === "POST" || method === "PATCH" ? { "idempotency-key": randomUUID() } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 8 });
  const tag = randomUUID().slice(0, 8);
  companyCode = `AP-${tag}`;
  otherCompanyCode = `AQ-${tag}`;
  const co = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Approval Co','33') RETURNING company_id`, [companyCode])).rows[0].company_id as string;
  const plant = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [co])).rows[0].plant_id as string;
  const cat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'FG','Finished','FINISHED') RETURNING category_id`, [co])).rows[0].category_id as string;
  const uom = (await db.query(`INSERT INTO uom (company_id, code) VALUES ($1,'NOS') RETURNING uom_id`, [co])).rows[0].uom_id as string;
  const item = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,'FG-A','Finished A',$2,$3) RETURNING item_id`, [co, cat, uom])).rows[0].item_id as string;
  const bom = (await db.query(`INSERT INTO bom_header (company_id, parent_item_id) VALUES ($1,$2) RETURNING bom_id`, [co, item])).rows[0].bom_id as string;

  const hash = await hashPassword(PASSWORD);
  const mkRole = async (code: string, perms: string[]) => {
    const r = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,$2,$2) RETURNING role_id`, [co, code])).rows[0].role_id as string;
    await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = ANY($2)`, [r, perms]);
    return r;
  };
  const drafter = await mkRole("BOM_DRAFTER", ["BOM.VIEW", "BOM.CREATE"]);
  const approver = await mkRole("BOM_APPROVER", ["BOM.VIEW", "BOM.APPROVE"]);
  const viewer = await mkRole("VIEWER", ["BOM.VIEW"]);
  const mkUser = async (c: string, name: string) => (await db.query(
    `INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [c, name, hash])).rows[0].user_id as string;
  creatorId = await mkUser(co, "creator");
  approverId = await mkUser(co, "approver");
  await db.query(`INSERT INTO approval_grant (company_id, user_id, approval_type) VALUES ($1,$2,'BOM')`, [co, approverId]);
  const viewerId = await mkUser(co, "viewer");
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [creatorId, drafter, plant]);
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [approverId, approver, plant]);
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [viewerId, viewer, plant]);

  // A second company with its own approver, to check that approval never crosses companies.
  const other = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Outsider Co','27') RETURNING company_id`, [otherCompanyCode])).rows[0].company_id as string;
  const otherRole = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,'BOM_APPROVER','BOM_APPROVER') RETURNING role_id`, [other])).rows[0].role_id as string;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = ANY($2)`, [otherRole, ["BOM.VIEW", "BOM.APPROVE"]]);
  const otherPlant = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'O1','Other plant','27') RETURNING plant_id`, [other])).rows[0].plant_id as string;
  const outsiderId = await mkUser(other, "outsider");
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [outsiderId, otherRole, otherPlant]);

  // A draft version created by the creator.
  bomVersion = (await db.query(`INSERT INTO bom_version (bom_id, revision, created_by) VALUES ($1, 1, $2) RETURNING bom_version_id`, [bom, creatorId])).rows[0].bom_version_id as string;

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;

  const login = async (company: string, username: string) => (await call("POST", "/auth/login", undefined, { company, username, password: PASSWORD })).body.token as string;
  creatorToken = await login(companyCode, "creator");
  approverToken = await login(companyCode, "approver");
  viewerToken = await login(companyCode, "viewer");
  outsiderToken = await login(otherCompanyCode, "outsider");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("approval: a user without BOM.APPROVE is refused with 403, and the refusal is logged", async () => {
  const r = await call("POST", `/bom-versions/${bomVersion}/approve`, viewerToken, {});
  assert.equal(r.status, 403);
  const denied = await db.query(`SELECT 1 FROM audit_log WHERE action='DENY' AND reason='BOM.APPROVE' AND user_id=(SELECT user_id FROM app_user WHERE username='viewer' AND company_id=(SELECT company_id FROM company WHERE code=$1))`, [companyCode]);
  assert.ok((denied.rowCount ?? 0) >= 1, "the refusal should be logged");
  const still = await db.query(`SELECT status FROM bom_version WHERE bom_version_id=$1`, [bomVersion]);
  assert.equal(still.rows[0].status, "DRAFT");
});

test("approval: the creator cannot approve their own BOM version, even with the approve role", async () => {
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) SELECT $1, role_id, plant_id FROM user_role_plant WHERE user_id=$2`, [creatorId, approverId]);
  const r = await call("POST", `/bom-versions/${bomVersion}/approve`, creatorToken, {});
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "SAME_USER_APPROVAL");
  const still = await db.query(`SELECT status FROM bom_version WHERE bom_version_id=$1`, [bomVersion]);
  assert.equal(still.rows[0].status, "DRAFT");
});

test("approval: a different user with the role approves a draft; approver and time are recorded and audited", async () => {
  const r = await call("POST", `/bom-versions/${bomVersion}/approve`, approverToken, {});
  assert.equal(r.status, 200);
  assert.equal(r.body.status, "APPROVED");
  const row = await db.query(`SELECT status, approved_by, approved_at FROM bom_version WHERE bom_version_id=$1`, [bomVersion]);
  assert.equal(row.rows[0].approved_by, approverId);
  assert.ok(row.rows[0].approved_at);
  const audit = await db.query(`SELECT user_id FROM audit_log WHERE entity_type='bom_version' AND entity_id=$1 AND action='UPDATE' ORDER BY audit_id DESC LIMIT 1`, [bomVersion]);
  assert.equal(audit.rows[0].user_id, approverId);
});

test("approval: an approved version cannot be approved again, edited, or moved back to draft", async () => {
  const again = await call("POST", `/bom-versions/${bomVersion}/approve`, approverToken, {});
  assert.equal(again.status, 400);
  assert.equal(again.body.code, "BOM_NOT_DRAFT");

  await assert.rejects(db.query(`UPDATE bom_version SET effective_from = '2026-01-01' WHERE bom_version_id=$1`, [bomVersion]), /cannot be changed/);
  await assert.rejects(db.query(`UPDATE bom_version SET status = 'DRAFT' WHERE bom_version_id=$1`, [bomVersion]), /cannot be changed/);
  await assert.rejects(db.query(`DELETE FROM bom_version WHERE bom_version_id=$1`, [bomVersion]), /cannot be changed/);

  // Retiring it is the one change allowed.
  await db.query(`UPDATE bom_version SET status='INACTIVE' WHERE bom_version_id=$1`, [bomVersion]);
  const row = await db.query(`SELECT status FROM bom_version WHERE bom_version_id=$1`, [bomVersion]);
  assert.equal(row.rows[0].status, "INACTIVE");
});

test("approval: a user from another company cannot approve this version", async () => {
  const fresh = (await db.query(`INSERT INTO bom_version (bom_id, revision, created_by) SELECT bom_id, 9, $1 FROM bom_version WHERE bom_version_id=$2 RETURNING bom_version_id`, [creatorId, bomVersion])).rows[0].bom_version_id as string;
  const r = await call("POST", `/bom-versions/${fresh}/approve`, outsiderToken, {});
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "BOM_NOT_FOUND");
  const still = await db.query(`SELECT status FROM bom_version WHERE bom_version_id=$1`, [fresh]);
  assert.equal(still.rows[0].status, "DRAFT");
});
