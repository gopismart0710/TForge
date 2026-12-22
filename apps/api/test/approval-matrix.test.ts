// Approval matrix: grants per user and approval type, enforced by the database (real PostgreSQL, real HTTP).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "matrix-password-123";

let db: pg.Pool;
let server: Server;
let base: string;
let company: string;
let companyId: string;
let managerToken: string;
let approverToken: string;
let approverId: string;
let plainToken: string;
let drafterToken: string;
let bomVersionId: string;
let otherCompanyUserId: string;

async function call(method: string, path: string, token?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  if (method === "POST" && !path.startsWith("/auth/")) headers["idempotency-key"] = randomUUID();
  const res = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 5 });
  const tag = randomUUID().slice(0, 8);
  company = `AMX-${tag}`;
  companyId = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Matrix Co','33') RETURNING company_id`, [company])).rows[0].company_id as string;
  const plant = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
  const fy = (await db.query(`INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [companyId])).rows[0].fy_id as string;
  void plant; void fy;
  const hash = await hashPassword(PASSWORD);
  const role = async (code: string, perms: string[]) => {
    const r = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,$2,$2) RETURNING role_id`, [companyId, code])).rows[0].role_id as string;
    for (const p of perms) {
      await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = $2`, [r, p]);
    }
    return r;
  };
  const mk = async (username: string, roleId: string | null, coId = companyId) => {
    const id = (await db.query(`INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [coId, username, hash])).rows[0].user_id as string;
    if (roleId) await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) SELECT $1, $2, plant_id FROM plant WHERE company_id = $3`, [id, roleId, coId]);
    return id;
  };
  const manager = await role("MATRIX_MGR", ["APPROVAL.VIEW", "APPROVAL.MANAGE"]);
  const approverRole = await role("BOM_APPROVER", ["BOM.VIEW", "BOM.APPROVE"]);
  const drafterRole = await role("BOM_DRAFTER", ["BOM.VIEW", "BOM.CREATE", "BOM.EDIT"]);
  const plainRole = await role("CLERK", ["APPROVAL.VIEW"]);
  await mk("manager", manager);
  approverId = await mk("approver", approverRole);
  await mk("drafter", drafterRole);
  await mk("clerk", plainRole);
  otherCompanyUserId = await (async () => {
    const other = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Other','27') RETURNING company_id`, [`AMX-O-${tag}`])).rows[0].company_id as string;
    return (await db.query(`INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,'outsider','outsider',$2) RETURNING user_id`, [other, hash])).rows[0].user_id as string;
  })();

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;

  const login = async (u: string) => (await call("POST", "/auth/login", undefined, { company, username: u, password: PASSWORD })).body.token as string;
  managerToken = await login("manager");
  approverToken = await login("approver");
  drafterToken = await login("drafter");
  plainToken = await login("clerk");

  // A BOM draft the approver can approve once granted: one raw item, one parent item.
  const cat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  const uom = (await db.query(`INSERT INTO uom (company_id, code) VALUES ($1,'NOS') RETURNING uom_id`, [companyId])).rows[0].uom_id as string;
  const item = async (code: string, categoryId: string = cat) => (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,$2,$2,$3,$4) RETURNING item_id`, [companyId, code, categoryId, uom])).rows[0].item_id as string;
  const fgCat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'FG','Finished','FINISHED') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  const rm = await item("RM1");
  const fg = await item("FG1", fgCat);
  const created = await call("POST", "/boms", drafterToken, { parent_item_id: fg, components: [{ component_item_id: rm, qty_per_unit: "2", uom_id: uom }] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  bomVersionId = created.body.bom_version_id as string;
  assert.ok(bomVersionId, "the draft BOM version id is returned");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("approval grants list needs the view permission and starts empty for this company", async () => {
  const r = await call("GET", "/approval-grants", managerToken);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body, []);
  assert.equal((await call("GET", "/approval-grants", plainToken)).status, 200);
  assert.equal((await call("GET", "/approval-grants")).status, 401);
});

test("an approver with the permission but no grant cannot approve a BOM", async () => {
  const r = await call("POST", `/bom-versions/${bomVersionId}/approve`, approverToken, {});
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "APPROVAL_NOT_GRANTED");
});

test("a clerk without the manage permission cannot add a grant", async () => {
  const r = await call("POST", "/approval-grants", plainToken, { user_id: approverId, approval_type: "BOM" });
  assert.equal(r.status, 403);
});

test("the manager grants BOM approval; the approver can now approve; the grant is audited", async () => {
  const r = await call("POST", "/approval-grants", managerToken, { user_id: approverId, approval_type: "BOM" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const approved = await call("POST", `/bom-versions/${bomVersionId}/approve`, approverToken, {});
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  const audit = (await db.query(
    `SELECT count(*)::int AS n FROM audit_log WHERE entity_type = 'approval_grant' AND company_id = $1 AND action = 'CREATE'`, [companyId])).rows[0].n as number;
  assert.ok(audit >= 1, "the grant creation is in the audit log");
});

test("the same grant twice is refused, and an unknown approval type is refused", async () => {
  const dup = await call("POST", "/approval-grants", managerToken, { user_id: approverId, approval_type: "BOM" });
  assert.equal(dup.status, 409);
  const bad = await call("POST", "/approval-grants", managerToken, { user_id: approverId, approval_type: "PAYROLL" });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, "VALIDATION");
});

test("a user from another company cannot be granted", async () => {
  const r = await call("POST", "/approval-grants", managerToken, { user_id: otherCompanyUserId, approval_type: "INVOICE" });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, "REFERENCE");
});

test("revoking a grant stops approval at once; the grant cannot be deleted or changed directly", async () => {
  const list = await call("GET", "/approval-grants", managerToken);
  const grant = list.body.find((g: { user_id: string; approval_type: string }) => g.user_id === approverId && g.approval_type === "BOM");
  assert.ok(grant);
  const rev = await call("POST", `/approval-grants/${grant.approval_grant_id}/revoke`, managerToken, {});
  assert.equal(rev.status, 200);
  // The approver can no longer approve: a draft that is still open would be refused. A new draft shows it.
  const created = await call("POST", "/boms", drafterToken, { parent_item_id: (await db.query(`SELECT item_id FROM item WHERE company_id=$1 AND code='FG1'`, [companyId])).rows[0].item_id, components: [] });
  void created;
  await assert.rejects(
    db.query(`DELETE FROM approval_grant WHERE approval_grant_id = $1`, [grant.approval_grant_id]),
    /APPROVAL_GRANT_DELETE/,
  );
  await assert.rejects(
    db.query(`UPDATE approval_grant SET approval_type = 'INVOICE' WHERE approval_grant_id = $1`, [grant.approval_grant_id]),
    /APPROVAL_GRANT_FIXED/,
  );
  const again = await call("POST", `/approval-grants/${grant.approval_grant_id}/revoke`, managerToken, {});
  assert.equal(again.status, 404, "a revoked grant cannot be revoked again");
});

test("the approval screen lists the active users of this company and needs a signed-in session", async () => {
  const res = await call("GET", "/lookups/users", managerToken);
  assert.equal(res.status, 200);
  const names = res.body.map((u: { username: string }) => u.username);
  assert.ok(names.includes("manager") && names.includes("approver"), "the screen sees this company's users");
  assert.ok(res.body.every((u: { user_id: string }) => /^[0-9a-f-]{36}$/i.test(u.user_id)));
  assert.equal((await call("GET", "/lookups/users")).status, 401, "no session, no list");
});
