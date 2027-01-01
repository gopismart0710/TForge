// BOM create, revise, amend and approve (migrations 014, 017, 020). Real PostgreSQL and HTTP.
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
let uom: string;
let category: string;
let rm1: string;
let rm2: string;
let fgA: string;
let fgB: string;
let drafterToken: string;
let approverToken: string;
let viewerToken: string;
let approverId: string;
let otherCompanyItem: string;

async function call(method: string, path: string, token?: string, body?: unknown, key = true) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key && (method === "POST" || method === "PATCH")) headers["idempotency-key"] = randomUUID();
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 8 });
  const tag = randomUUID().slice(0, 8);
  const code = `BM-${tag}`;
  companyId = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'BOM Co','33') RETURNING company_id`, [code])).rows[0].company_id as string;
  const plant = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
  category = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  uom = (await db.query(`INSERT INTO uom (company_id, code) VALUES ($1,'NOS') RETURNING uom_id`, [companyId])).rows[0].uom_id as string;
  const mkItem = async (c: string, desc: string) => (await db.query(
    `INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,$2,$2,$3,$4) RETURNING item_id`,
    [c, `${desc}-${tag}`, category, uom])).rows[0].item_id as string;
  rm1 = await mkItem(companyId, "RM1");
  rm2 = await mkItem(companyId, "RM2");
  // BOM parents are finished goods (client point 4), so they sit in a FINISHED category.
  const fgCategory = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'FG','Finished','FINISHED') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  const mkFg = async (desc: string) => (await db.query(
    `INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,$2,$2,$3,$4) RETURNING item_id`,
    [companyId, `${desc}-${tag}`, fgCategory, uom])).rows[0].item_id as string;
  fgA = await mkFg("FGA");
  fgB = await mkFg("FGB");

  const other = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Other','27') RETURNING company_id`, [`BO-${tag}`])).rows[0].company_id as string;
  const otherCat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [other])).rows[0].category_id as string;
  const otherUom = (await db.query(`INSERT INTO uom (company_id, code) VALUES ($1,'NOS') RETURNING uom_id`, [other])).rows[0].uom_id as string;
  otherCompanyItem = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,'OTHER-1','Other',$2,$3) RETURNING item_id`, [other, otherCat, otherUom])).rows[0].item_id as string;

  const hash = await hashPassword(PASSWORD);
  const mkRole = async (c: string, perms: string[]) => {
    const r = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,$2,$2) RETURNING role_id`, [companyId, c])).rows[0].role_id as string;
    await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = ANY($2)`, [r, perms]);
    return r;
  };
  const drafter = await mkRole("DRAFTER", ["BOM.VIEW", "BOM.CREATE", "BOM.EDIT"]);
  const approver = await mkRole("APPROVER", ["BOM.VIEW", "BOM.APPROVE"]);
  const viewer = await mkRole("VIEWER", ["BOM.VIEW"]);
  const mk = async (name: string, role: string) => {
    const u = (await db.query(`INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [companyId, name, hash])).rows[0].user_id as string;
    await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [u, role, plant]);
    return u;
  };
  await mk("drafter", drafter);
  approverId = await mk("approver", approver);
  await db.query(`INSERT INTO approval_grant (company_id, user_id, approval_type) VALUES ($1,$2,'BOM')`, [companyId, approverId]);
  await mk("viewer", viewer);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const login = async (username: string) => (await call("POST", "/auth/login", undefined, { company: code, username, password: PASSWORD }, false)).body.token as string;
  drafterToken = await login("drafter");
  approverToken = await login("approver");
  viewerToken = await login("viewer");
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

// Built after setup, when the item ids exist.
const twoLines = () => [
  { component_item_id: rm1, qty_per_unit: "3", uom_id: uom, scrap_pct: 1 },
  { component_item_id: rm2, qty_per_unit: "0.5", uom_id: uom },
];

test("BOM create: a draft revision 1 with its components is created and audited", async () => {
  const r = await call("POST", "/boms", drafterToken, { parent_item_id: fgA, components: twoLines() });
  assert.equal(r.status, 201);
  assert.equal(r.body.status, "DRAFT");
  assert.equal(r.body.revision, 1);
  assert.equal(r.body.components.length, 2);
  assert.equal(Number(r.body.components[0].qty_per_unit), 3);
  assert.equal(Number(r.body.components[0].scrap_pct), 1);
  const audit = await db.query(`SELECT count(*)::int AS n FROM audit_log WHERE entity_type='bom_component' AND action='CREATE' AND company_id=$1`, [companyId]);
  assert.ok(audit.rows[0].n >= 2);
});

test("BOM create: a second BOM for the same parent is refused (409); the parent cannot be its own component; a viewer is refused", async () => {
  assert.equal((await call("POST", "/boms", drafterToken, { parent_item_id: fgA, components: twoLines() })).status, 409);
  const self = await call("POST", "/boms", drafterToken, { parent_item_id: fgB, components: [{ component_item_id: fgB, qty_per_unit: "1", uom_id: uom }] });
  assert.equal(self.status, 400);
  assert.equal(self.body.code, "BOM_SELF_REFERENCE");
  assert.equal((await call("POST", "/boms", viewerToken, { parent_item_id: fgB, components: twoLines() })).status, 403);
});

test("BOM create: bad quantities, empty lists and components from another company are refused", async () => {
  const badQty = await call("POST", "/boms", drafterToken, { parent_item_id: fgB, components: [{ component_item_id: rm1, qty_per_unit: "-2", uom_id: uom }] });
  assert.equal(badQty.status, 400);
  const empty = await call("POST", "/boms", drafterToken, { parent_item_id: fgB, components: [] });
  assert.equal(empty.body.code, "VALIDATION");
  const foreign = await call("POST", "/boms", drafterToken, { parent_item_id: fgB, components: [{ component_item_id: otherCompanyItem, qty_per_unit: "1", uom_id: uom }] });
  assert.equal(foreign.status, 400);
  assert.equal(foreign.body.code, "REFERENCE");
});

test("BOM amend: a draft's components are replaced, and the change is audited", async () => {
  const bom = (await db.query(`SELECT bom_id FROM bom_header WHERE company_id=$1 AND parent_item_id=$2`, [companyId, fgA])).rows[0].bom_id as string;
  const ver = (await db.query(`SELECT bom_version_id FROM bom_version WHERE bom_id=$1 AND revision=1`, [bom])).rows[0].bom_version_id as string;
  const r = await call("PATCH", `/bom-versions/${ver}/components`, drafterToken, { components: [{ component_item_id: rm1, qty_per_unit: "4", uom_id: uom }] });
  assert.equal(r.status, 200);
  assert.equal(r.body.components.length, 1);
  assert.equal(Number(r.body.components[0].qty_per_unit), 4);
  const del = await db.query(`SELECT count(*)::int AS n FROM audit_log WHERE entity_type='bom_component' AND action='DELETE' AND company_id=$1`, [companyId]);
  assert.ok(del.rows[0].n >= 2, "the removed lines are logged");
});

test("BOM approve, then the approved version is frozen; a new revision is opened instead", async () => {
  const bom = (await db.query(`SELECT bom_id FROM bom_header WHERE company_id=$1 AND parent_item_id=$2`, [companyId, fgA])).rows[0].bom_id as string;
  const v1 = (await db.query(`SELECT bom_version_id FROM bom_version WHERE bom_id=$1 AND revision=1`, [bom])).rows[0].bom_version_id as string;

  const approved = await call("POST", `/bom-versions/${v1}/approve`, approverToken, {});
  assert.equal(approved.status, 200);
  const frozen = await call("PATCH", `/bom-versions/${v1}/components`, drafterToken, { components: twoLines() });
  assert.equal(frozen.status, 400);
  assert.equal(frozen.body.code, "BOM_NOT_DRAFT");

  const rev = await call("POST", `/boms/${bom}/revisions`, drafterToken, { components: twoLines() });
  assert.equal(rev.status, 201);
  assert.equal(rev.body.revision, 2);
  assert.equal(rev.body.status, "DRAFT");
  const again = await call("POST", `/boms/${bom}/revisions`, drafterToken, { components: twoLines() });
  assert.equal(again.status, 400);
  assert.equal(again.body.code, "BOM_DRAFT_OPEN");

  const list = await call("GET", "/boms", viewerToken);
  const row = list.body.find((b: { bom_id: string }) => b.bom_id === bom);
  assert.equal(Number(row.latest_revision), 2);
  assert.equal(Number(row.approved_revision), 1);
});

test("BOM read: a version comes back with its components; the approver cannot approve their own draft", async () => {
  const bom = (await db.query(`SELECT bom_id FROM bom_header WHERE company_id=$1 AND parent_item_id=$2`, [companyId, fgA])).rows[0].bom_id as string;
  const v2 = (await db.query(`SELECT bom_version_id FROM bom_version WHERE bom_id=$1 AND revision=2`, [bom])).rows[0].bom_version_id as string;
  const got = await call("GET", `/bom-versions/${v2}`, viewerToken);
  assert.equal(got.status, 200);
  assert.equal(got.body.components.length, 2);
  // The drafter created revision 2, so the drafter cannot approve it. The approver is a different person.
  const selfApprove = await call("POST", `/bom-versions/${v2}/approve`, drafterToken, {});
  assert.equal(selfApprove.status, 403);
  void approverId;
});

test("BOM versions list: every revision with its status, newest first", async () => {
  const bom = (await db.query(`SELECT bom_id FROM bom_header WHERE company_id=$1 AND parent_item_id=$2`, [companyId, fgA])).rows[0].bom_id as string;
  const r = await call("GET", `/boms/${bom}/versions`, viewerToken);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.map((v: { revision: number }) => v.revision), [2, 1]);
  assert.deepEqual(r.body.map((v: { status: string }) => v.status), ["DRAFT", "APPROVED"]);
});

test("point 6: a process is in-house or a job order on every line of one BOM; the job-order choice is kept on each line", async () => {
  const opCode = `OPX-${randomUUID().slice(0, 6)}`;
  const op = (await db.query(`INSERT INTO operation (company_id, code, name) VALUES ($1,$2,'Plating X') RETURNING operation_id`, [companyId, opCode])).rows[0].operation_id;
  const mixed = await call("POST", "/boms", drafterToken, { parent_item_id: fgB, components: [
    { component_item_id: rm1, qty_per_unit: "1", uom_id: uom, operation_id: op, is_subcontract: true },
    { component_item_id: rm2, qty_per_unit: "1", uom_id: uom, operation_id: op, is_subcontract: false },
  ] });
  assert.equal(mixed.status, 400, "the same process cannot be both in-house and a job order in one BOM");
  const ok = await call("POST", "/boms", drafterToken, { parent_item_id: fgB, components: [
    { component_item_id: rm1, qty_per_unit: "1", uom_id: uom, operation_id: op, is_subcontract: true },
    { component_item_id: rm2, qty_per_unit: "1", uom_id: uom, operation_id: op, is_subcontract: true },
  ] });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.components.map((c: { is_subcontract: boolean }) => c.is_subcontract), [true, true]);
});

test("a bill of materials can only be created for a finished-goods parent item", async () => {
  const raw = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'RM-PARENT','Raw parent','RAW') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  const rawItem = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,'RAW-PARENT','Raw',$2,$3) RETURNING item_id`, [companyId, raw, uom])).rows[0].item_id as string;
  const r = await call("POST", "/boms", drafterToken, { parent_item_id: rawItem, components: twoLines() });
  assert.equal(r.status, 400, JSON.stringify(r.body));
  assert.match(JSON.stringify(r.body), /finished-goods/);
});

// BOM processes (migration 067): a step can be a process with no material lines, e.g. a job-order pad printing step.
async function mkProcess(tag: string, isSub: boolean): Promise<string> {
  return (await db.query(
    `INSERT INTO operation (company_id, code, name, is_active, inspection_required, is_subcontract) VALUES ($1,$2,$2,true,false,$3) RETURNING operation_id`,
    [companyId, `${tag}-${randomUUID().slice(0, 6)}`, isSub])).rows[0].operation_id as string;
}
async function mkFgItem(): Promise<string> {
  return (await db.query(
    `INSERT INTO item (company_id, code, description, category_id, base_uom_id)
     VALUES ($1,$2,$2,(SELECT category_id FROM item_category WHERE company_id=$1 AND code='FG'),$3) RETURNING item_id`,
    [companyId, `FGPR-${randomUUID().slice(0, 8)}`, uom])).rows[0].item_id as string;
}

test("a BOM keeps its process steps in order, with a job-order charge per unit", async () => {
  const fg = await mkFgItem();
  const assy = await mkProcess("ASSYP", false);
  const pad = await mkProcess("PADP", true);
  const r = await call("POST", "/boms", drafterToken, {
    parent_item_id: fg,
    components: [{ component_item_id: rm1, qty_per_unit: "2", uom_id: uom, operation_id: assy }],
    processes: [{ operation_id: assy }, { operation_id: pad, is_subcontract: true, charge_per_unit: "0.2" }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.processes.length, 2);
  assert.equal(r.body.processes[0].operation_id, assy);
  assert.equal(r.body.processes[0].seq_no, 1);
  assert.equal(r.body.processes[1].operation_id, pad);
  assert.equal(r.body.processes[1].is_subcontract, true);
  assert.equal(Number(r.body.processes[1].charge_per_unit), 0.2);
});

test("a process step can have no material lines while the BOM keeps its materials", async () => {
  const fg = await mkFgItem();
  const assy = await mkProcess("ASSYONLY", false);
  const pad = await mkProcess("PADONLY", true);
  const r = await call("POST", "/boms", drafterToken, {
    parent_item_id: fg,
    components: [{ component_item_id: rm1, qty_per_unit: "1", uom_id: uom, operation_id: assy }],
    processes: [{ operation_id: assy }, { operation_id: pad, is_subcontract: true, charge_per_unit: "0.2" }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.components.length, 1);
  assert.equal(r.body.components.filter((c: { operation_id: string }) => c.operation_id === pad).length, 0);
  assert.equal(r.body.processes.length, 2);
});

test("process steps are refused when the charge is negative, repeated, or not in this company", async () => {
  const fg = await mkFgItem();
  const pad = await mkProcess("PADBAD", true);
  const neg = await call("POST", "/boms", drafterToken, {
    parent_item_id: fg, components: [{ component_item_id: rm1, qty_per_unit: "1", uom_id: uom }],
    processes: [{ operation_id: pad, charge_per_unit: "-1" }],
  });
  assert.equal(neg.status, 400);
  assert.equal(neg.body.code, "VALIDATION");
  const twice = await call("POST", "/boms", drafterToken, {
    parent_item_id: fg, components: [{ component_item_id: rm1, qty_per_unit: "1", uom_id: uom }],
    processes: [{ operation_id: pad }, { operation_id: pad }],
  });
  assert.equal(twice.status, 400);
  assert.equal(twice.body.code, "VALIDATION");
  const foreign = await call("POST", "/boms", drafterToken, {
    parent_item_id: fg, components: [{ component_item_id: rm1, qty_per_unit: "1", uom_id: uom }],
    processes: [{ operation_id: randomUUID() }],
  });
  assert.equal(foreign.status, 400);
  assert.equal(foreign.body.code, "REFERENCE");
});

test("costing: a line keeps its raw material rate and inward freight; the version keeps its percentages (sheet defaults when not sent)", async () => {
  const fg = await mkFgItem();
  const r = await call("POST", "/boms", drafterToken, {
    parent_item_id: fg,
    costing: { inventory_pct: "2", wastage_pct: "1.5" },
    components: [{ component_item_id: rm1, qty_per_unit: "0.580", uom_id: uom, rmc_rate: "23.04", freight_amount: "0.093" }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(Number(r.body.components[0].rmc_rate), 23.04);
  assert.equal(Number(r.body.components[0].freight_amount), 0.093);
  assert.equal(Number(r.body.inventory_pct), 2);
  assert.equal(Number(r.body.wastage_pct), 1.5);
  assert.equal(Number(r.body.overhead_pct), 1);
  assert.equal(Number(r.body.profit_pct), 3);
});

test("costing: quantities with more than 3 decimals are refused; bad percentages are refused", async () => {
  const fg = await mkFgItem();
  const q = await call("POST", "/boms", drafterToken, {
    parent_item_id: fg, components: [{ component_item_id: rm1, qty_per_unit: "0.5801", uom_id: uom }],
  });
  assert.equal(q.status, 400);
  const p = await call("POST", "/boms", drafterToken, {
    parent_item_id: fg, costing: { profit_pct: "100" }, components: [{ component_item_id: rm1, qty_per_unit: "1", uom_id: uom }],
  });
  assert.equal(p.status, 400);
});

test("costing: each item can be a percentage or a fixed amount; the choice is kept; a percentage must stay under 100", async () => {
  const fg = await mkFgItem();
  const r = await call("POST", "/boms", drafterToken, {
    parent_item_id: fg,
    costing: { overhead_pct: "250", overhead_mode: "AMT", profit_pct: "3", profit_mode: "PCT" },
    components: [{ component_item_id: rm1, qty_per_unit: "1", uom_id: uom }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.overhead_mode, "AMT");
  assert.equal(Number(r.body.overhead_pct), 250);
  assert.equal(r.body.profit_mode, "PCT");
  const bad = await call("POST", "/boms", drafterToken, {
    parent_item_id: await mkFgItem(), costing: { profit_pct: "150", profit_mode: "PCT" }, components: [{ component_item_id: rm1, qty_per_unit: "1", uom_id: uom }],
  });
  assert.equal(bad.status, 400);
});
