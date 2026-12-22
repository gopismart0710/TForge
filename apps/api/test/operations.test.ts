// Operations master and the operation on each BOM line (routing, part 1; migration 034). Real PostgreSQL and HTTP.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "operations-password-123";

let db: pg.Pool;
let server: Server;
let base: string;
let companyId: string;
let uom: string;
let rm: string;
let fg: string;
let token: string;
let viewerToken: string;
let cutting: string;
let crimping: string;
let otherCompanyOp: string;

async function call(method: string, path: string, tok?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (tok) headers.authorization = `Bearer ${tok}`;
  if (method === "POST" || method === "PATCH") headers["idempotency-key"] = randomUUID();
  const res = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 5 });
  const tag = randomUUID().slice(0, 8);
  companyId = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Routing Co','33') RETURNING company_id`, [`OP-${tag}`])).rows[0].company_id as string;
  const plant = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
  const cat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  uom = (await db.query(`INSERT INTO uom (company_id, code) VALUES ($1,'NOS') RETURNING uom_id`, [companyId])).rows[0].uom_id as string;
  rm = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,'RM-OP','Wire',$2,$3) RETURNING item_id`, [companyId, cat, uom])).rows[0].item_id as string;
  const fgCat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'FG','Finished','FINISHED') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  fg = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,'FG-OP','Harness',$2,$3) RETURNING item_id`, [companyId, fgCat, uom])).rows[0].item_id as string;
  const other = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Other','27') RETURNING company_id`, [`OPX-${tag}`])).rows[0].company_id as string;
  otherCompanyOp = (await db.query(`INSERT INTO operation (company_id, code, name) VALUES ($1,'OTH','Other') RETURNING operation_id`, [other])).rows[0].operation_id as string;

  const hash = await hashPassword(PASSWORD);
  const mkRole = async (code: string, perms: string[]) => {
    const r = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,$2,$2) RETURNING role_id`, [companyId, code])).rows[0].role_id as string;
    await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = ANY($2)`, [r, perms]);
    return r;
  };
  const planner = await mkRole("PLANNER", ["OPERATION.VIEW", "OPERATION.CREATE", "OPERATION.EDIT", "BOM.VIEW", "BOM.CREATE", "BOM.EDIT"]);
  const viewer = await mkRole("VIEWER", ["OPERATION.VIEW"]);
  const mkUser = async (name: string, roleId: string) => {
    const id = (await db.query(`INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,$2,$2,$3) RETURNING user_id`, [companyId, name, hash])).rows[0].user_id as string;
    await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [id, roleId, plant]);
  };
  await mkUser("planner", planner);
  await mkUser("viewer", viewer);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const login = async (u: string) => (await call("POST", "/auth/login", undefined, { company: `OP-${tag}`, username: u, password: PASSWORD })).body.token as string;
  token = await login("planner");
  viewerToken = await login("viewer");
});

after(async () => {
  server?.close();
  await db?.end();
});

test("operations can be created, listed and renamed; the code is unique in the company", async () => {
  const a = await call("POST", "/operations", token, { name: "Cutting" });
  assert.equal(a.status, 201, JSON.stringify(a.body));
  cutting = a.body.operation_id;
  const b = await call("POST", "/operations", token, { name: "Crimping" });
  assert.equal(b.status, 201);
  crimping = b.body.operation_id;
  assert.equal((await call("POST", "/operations", token, { name: "Cutting" })).status, 409, "a name already in use is refused");
  assert.equal((await call("POST", "/operations", token, { name: "  cutting " })).status, 409, "a name already in use is refused whatever the case or spacing");
  const list = await call("GET", "/operations", viewerToken);
  assert.equal(list.status, 200);
  assert.ok(list.body.some((o: { operation_id: string }) => o.operation_id === cutting));
  const ren = await call("PATCH", `/operations/${crimping}`, token, { name: "Crimping and sealing" });
  assert.equal(ren.status, 200);
});

test("a viewer can list operations but cannot create them", async () => {
  assert.equal((await call("POST", "/operations", viewerToken, { code: "X1", name: "Nope" })).status, 403);
});

test("a BOM line can name an operation; the operation comes back with the line", async () => {
  const r = await call("POST", "/boms", token, {
    parent_item_id: fg,
    components: [
      { component_item_id: rm, qty_per_unit: "2", uom_id: uom, operation_id: cutting },
    ],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const ver = (await db.query(`SELECT bom_version_id FROM bom_version WHERE bom_id=$1 AND revision=1`, [r.body.bom_id])).rows[0].bom_version_id as string;
  const detail = await call("GET", `/bom-versions/${ver}`, token);
  assert.equal(detail.status, 200);
  assert.equal(detail.body.components[0].operation_id, cutting);
});

test("a BOM line with no operation is allowed; an operation from another company or a missing one is refused", async () => {
  const fg2 = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id)
    SELECT company_id, 'FG-OP2', 'Harness 2', category_id, base_uom_id FROM item WHERE item_id = $1 RETURNING item_id`, [fg])).rows[0].item_id as string;
  const none = await call("POST", "/boms", token, { parent_item_id: fg2, components: [{ component_item_id: rm, qty_per_unit: "1", uom_id: uom, operation_id: null }] });
  assert.equal(none.status, 201, JSON.stringify(none.body));
  const foreign = await call("POST", "/boms", token, { parent_item_id: fg2, components: [{ component_item_id: rm, qty_per_unit: "1", uom_id: uom, operation_id: otherCompanyOp }] });
  assert.equal(foreign.status, 400);
  assert.match(foreign.body.message, /operation_id does not exist/);
  const missing = await call("POST", "/boms", token, { parent_item_id: fg2, components: [{ component_item_id: rm, qty_per_unit: "1", uom_id: uom, operation_id: randomUUID() }] });
  assert.equal(missing.status, 400);
});
