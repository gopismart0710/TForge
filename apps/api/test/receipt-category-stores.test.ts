// Point 11: each purchase inward line goes to the store of its material category (raw, semi-FG, FG).

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "category-store-123";
let db: pg.Pool;
let server: Server;
let base: string;
let companyId: string;
let plantId: string;
let fyId: string;
let supplierId: string;
let rawWh: string;
let wipWh: string;
let fgWh: string;
let rawItem: string;
let semiItem: string;
let fgItem: string;
let token: string;

async function call(method: string, path: string, t?: string, body?: unknown) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (t) headers.authorization = `Bearer ${t}`;
  if (method === "POST") headers["idempotency-key"] = randomUUID();
  const res = await fetch(`${base}${path}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  const tag = randomUUID().slice(0, 8);
  const company = `CAT-${tag}`;
  companyId = (await db.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'Category Store Co','33') RETURNING company_id`, [company])).rows[0].company_id;
  plantId = (await db.query(`INSERT INTO plant (company_id, code, name, state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`, [companyId])).rows[0].plant_id;
  fyId = (await db.query(`INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [companyId])).rows[0].fy_id;
  supplierId = (await db.query(`INSERT INTO supplier (company_id, code, name, state_code) VALUES ($1,'S1','Supplier','33') RETURNING supplier_id`, [companyId])).rows[0].supplier_id;
  rawWh = (await db.query(`INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1,$2,'RM1','RAW','Raw store') RETURNING warehouse_id`, [companyId, plantId])).rows[0].warehouse_id;
  wipWh = (await db.query(`INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1,$2,'SFG1','WIP','Semi-FG store') RETURNING warehouse_id`, [companyId, plantId])).rows[0].warehouse_id;
  fgWh = (await db.query(`INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1,$2,'FG1','FINISHED','FG store') RETURNING warehouse_id`, [companyId, plantId])).rows[0].warehouse_id;
  const uom = (await db.query(`INSERT INTO uom (company_id, code) VALUES ($1,'NOS') RETURNING uom_id`, [companyId])).rows[0].uom_id;
  const catOf = async (code: string, cls: string) => (await db.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,$2,$2,$3) RETURNING category_id`, [companyId, code, cls])).rows[0].category_id;
  const rawCat = await catOf("RM", "RAW");
  const semiCat = await catOf("SFG", "SEMI_FINISHED");
  const fgCat = await catOf("FG", "FINISHED");
  const itemIn = async (code: string, cat: string) => (await db.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,$2,$2,$3,$4) RETURNING item_id`, [companyId, code, cat, uom])).rows[0].item_id;
  rawItem = await itemIn("RM-1", rawCat);
  semiItem = await itemIn("SFG-1", semiCat);
  fgItem = await itemIn("FG-1", fgCat);
  const r = (await db.query(`INSERT INTO role (company_id, code, name) VALUES ($1,'STORES','STORES') RETURNING role_id`, [companyId])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = ANY($2)`, [r, ["GOODS_RECEIPT.CREATE", "GOODS_RECEIPT.VIEW", "SUPPLIER.VIEW"]]);
  const u = (await db.query(`INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,'stores','stores',$2) RETURNING user_id`, [companyId, await hashPassword(PASSWORD)])).rows[0].user_id;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [u, r, plantId]);
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  token = (await call("POST", "/auth/login", undefined, { company, username: "stores", password: PASSWORD })).body.token;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

test("each receipt line goes to the store of its material category", async () => {
  const r = await call("POST", "/goods-receipts", token, {
    supplier_id: supplierId, warehouse_id: rawWh, fy_id: fyId, doc_date: "2026-12-14",
    supplier_invoice_no: "INV-1", supplier_invoice_date: "2026-12-13", documents: ["INVOICE", "EWAY_BILL"],
    lines: [
      { item_id: rawItem, qty: "10", unit_rate: "5" },
      { item_id: semiItem, qty: "4", unit_rate: "20" },
      { item_id: fgItem, qty: "2", unit_rate: "100" },
    ],
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const lines = (await db.query(`SELECT item_id, warehouse_id FROM goods_receipt_line WHERE goods_receipt_id = $1 ORDER BY line_no`, [r.body.goods_receipt_id])).rows;
  assert.equal(lines[0].warehouse_id, rawWh, "raw material goes to the raw store");
  assert.equal(lines[1].warehouse_id, wipWh, "semi-finished goes to the semi-FG store");
  assert.equal(lines[2].warehouse_id, fgWh, "finished goods go to the FG store");
});
