// Reversing a goods receipt under FIFO: an unissued receipt comes out at its original value; an issued one is refused (real PostgreSQL, real HTTP).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "reversal-password-123";

let db: pg.Pool;
let server: Server;
let base: string;
let company: string;
let companyId: string;
let plantId: string;
let fyId: string;
let supplierId: string;
let rawId: string;
let itemId: string;
let userId: string;
let token: string;

async function call(method: string, path: string, tok?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (tok) headers.authorization = `Bearer ${tok}`;
  if (method === "POST" && !path.startsWith("/auth/")) headers["idempotency-key"] = randomUUID();
  const res = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function receive(qty: string, rate: string): Promise<string> {
  const r = await call("POST", "/goods-receipts", token, {
    supplier_id: supplierId, warehouse_id: rawId, fy_id: fyId, doc_date: "2026-12-14",
    documents: [], rate_alert_acknowledged: true, lines: [{ item_id: itemId, qty, unit_rate: rate }],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.goods_receipt_id as string;
}

async function balance(): Promise<{ qty: string; value: string }> {
  const r = (await db.query(`SELECT on_hand_qty::text AS q, value_amount::text AS v FROM stock_balance WHERE warehouse_id=$1 AND item_id=$2`, [rawId, itemId])).rows[0];
  return { qty: r?.q ?? "0", value: r?.v ?? "0" };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 5 });
  company = `REV-${randomUUID().slice(0, 8)}`;
  companyId = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Reversal Co','33') RETURNING company_id`, [company])).rows[0].company_id as string;
  plantId = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`, [companyId])).rows[0].plant_id as string;
  fyId = (await db.query(`INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [companyId])).rows[0].fy_id as string;
  supplierId = (await db.query(`INSERT INTO supplier (company_id, code, name, state_code) VALUES ($1,'V0001','Steel','33') RETURNING supplier_id`, [companyId])).rows[0].supplier_id as string;
  rawId = (await db.query(`INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1,$2,'RM1','RAW','Raw') RETURNING warehouse_id`, [companyId, plantId])).rows[0].warehouse_id as string;
  const cat = (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [companyId])).rows[0].category_id as string;
  const uom = (await db.query(`INSERT INTO uom (company_id, code) VALUES ($1,'KG') RETURNING uom_id`, [companyId])).rows[0].uom_id as string;
  itemId = (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,'RM-X','Coil',$2,$3) RETURNING item_id`, [companyId, cat, uom])).rows[0].item_id as string;

  const role = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,'STORES','STORES') RETURNING role_id`, [companyId])).rows[0].role_id as string;
  for (const p of ["GOODS_RECEIPT.CREATE", "GOODS_RECEIPT.VIEW", "GOODS_RECEIPT.REVERSE", "SUPPLIER.VIEW"]) {
    await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = $2`, [role, p]);
  }
  userId = (await db.query(`INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,'stores','Stores',$2) RETURNING user_id`, [companyId, await hashPassword(PASSWORD)])).rows[0].user_id as string;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [userId, role, plantId]);

  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  token = (await call("POST", "/auth/login", undefined, { company, username: "stores", password: PASSWORD })).body.token as string;
});

after(async () => {
  server?.close();
  await db?.end();
});

test("an unissued receipt reverses at its original value; stock returns to zero", async () => {
  const grn = await receive("100", "10");
  assert.deepEqual(await balance(), { qty: "100.000", value: "1000.00" });
  const r = await call("POST", `/goods-receipts/${grn}/reverse`, token, { doc_date: "2026-12-15" });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.total_value, "1000.00");
  assert.deepEqual(await balance(), { qty: "0.000", value: "0.00" });
});

test("a reversed receipt cannot be reversed again", async () => {
  const grn = await receive("20", "5");
  assert.equal((await call("POST", `/goods-receipts/${grn}/reverse`, token, { doc_date: "2026-12-15" })).status, 201);
  const again = await call("POST", `/goods-receipts/${grn}/reverse`, token, { doc_date: "2026-12-15" });
  assert.equal(again.status, 409);
});

test("a receipt whose goods were partly issued is refused and nothing moves", async () => {
  const grn = await receive("100", "10");
  const before = await balance();
  await db.query(`SELECT post_stock_movement($1,$2,$3,$4,'ISSUE_PROD',30,'TEST',$5,NULL,gen_random_uuid(),NULL,$6,false,NULL)`, [companyId, plantId, rawId, itemId, randomUUID(), userId]);
  const mid = await balance();
  const r = await call("POST", `/goods-receipts/${grn}/reverse`, token, { doc_date: "2026-12-15" });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /already been issued/);
  assert.deepEqual(await balance(), mid, "stock is unchanged by the refused reversal");
  assert.equal(before.qty, "100.000");
  const rows = (await db.query(`SELECT count(*)::int AS n FROM goods_receipt_reversal WHERE goods_receipt_id = $1`, [grn])).rows[0].n;
  assert.equal(rows, 0, "no reversal document is stored");
});

test("the reversal document is append-only and carries the stock ledger entries", async () => {
  const grn = await receive("10", "7");
  const r = await call("POST", `/goods-receipts/${grn}/reverse`, token, { doc_date: "2026-12-15" });
  assert.equal(r.status, 201);
  await assert.rejects(
    db.query(`UPDATE goods_receipt_reversal SET total_value = 1 WHERE reversal_id = $1`, [r.body.reversal_id]),
    /append-only/,
  );
  const ledger = (await db.query(
    `SELECT count(*)::int AS n FROM goods_receipt_reversal_line l JOIN stock_ledger s ON s.ledger_id = l.ledger_id
      WHERE l.reversal_id = $1 AND s.movement_type = 'ADJ_OUT'`, [r.body.reversal_id],
  )).rows[0].n;
  assert.equal(ledger, 1);
});
