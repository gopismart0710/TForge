// Point 18: Tally export. Vouchers must balance; text is escaped; dates in Tally form; only the four voucher types.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { createApp, tallyBalanced, tallyVoucherXml, tallyDate, tallyEscape, TALLY_LEDGERS } from "../src/app.ts";
import { hashPassword } from "../../../packages/auth/src/auth.ts";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
const PASSWORD = "tally-export-123";

test("a sales voucher balances: party debit equals the sales and tax credits", () => {
  const v = { type: "Sales" as const, date: "2026-12-14", number: "SI/26-27/0001", party: "Dhanam Auto",
    entries: [
      { ledger: "Dhanam Auto", amount: "118.00", debit: true },
      { ledger: TALLY_LEDGERS.sales, amount: "100.00", debit: false },
      { ledger: TALLY_LEDGERS.cgst, amount: "9.00", debit: false },
      { ledger: TALLY_LEDGERS.sgst, amount: "9.00", debit: false },
    ] };
  assert.equal(tallyBalanced(v), true);
  const unbalanced = { ...v, entries: [{ ledger: "Dhanam Auto", amount: "118.00", debit: true }, { ledger: TALLY_LEDGERS.sales, amount: "100.00", debit: false }] };
  assert.equal(tallyBalanced(unbalanced), false);
});

test("dates are written as YYYYMMDD and names are escaped", () => {
  assert.equal(tallyDate("2026-12-14"), "20261214");
  assert.equal(tallyEscape("A & B <Ltd> \"x\""), "A &amp; B &lt;Ltd&gt; &quot;x&quot;");
});

test("a voucher is written with its type, date, number, party and signed amounts", () => {
  const xml = tallyVoucherXml({ type: "Purchase Return", date: "2026-12-15", number: "PRET-1", party: "Steel & Co",
    entries: [
      { ledger: "Steel & Co", amount: "250.00", debit: true },
      { ledger: TALLY_LEDGERS.purchaseReturn, amount: "250.00", debit: false },
    ] });
  assert.match(xml, /<VOUCHERTYPENAME>Purchase Return<\/VOUCHERTYPENAME>/);
  assert.match(xml, /<DATE>20261215<\/DATE>/);
  assert.match(xml, /<PARTYLEDGERNAME>Steel &amp; Co<\/PARTYLEDGERNAME>/);
  assert.match(xml, /<AMOUNT>-250\.00<\/AMOUNT>/, "debit is negative");
  assert.match(xml, /<AMOUNT>250\.00<\/AMOUNT>/, "credit is positive");
});

let db: pg.Pool;
let server: Server;
let base: string;
let token: string;

before(async () => {
  db = new pg.Pool({ connectionString: CONN, max: 4 });
  const company = `TLY-${randomUUID().slice(0, 8)}`;
  const companyId = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Tally Co','33') RETURNING company_id`, [company])).rows[0].company_id;
  const plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant','33') RETURNING plant_id`, [companyId])).rows[0].plant_id;
  const r = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'ACC','ACC') RETURNING role_id`, [companyId])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = ANY($2)`, [r, ["INVOICE.VIEW"]]);
  const u = (await db.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'acc','acc',$2) RETURNING user_id`, [companyId, await hashPassword(PASSWORD)])).rows[0].user_id;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [u, r, plant]);
  server = createApp(db);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
  const res = await fetch(`${base}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ company, username: "acc", password: PASSWORD }) });
  token = (await res.json()).token;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.end();
});

async function exportCall(body: unknown) {
  const res = await fetch(`${base}/tally/export`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}`, "idempotency-key": randomUUID() }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

test("the export returns a Tally envelope with a file name, even for a range with no vouchers", async () => {
  const r = await exportCall({ from: "2026-04-01", to: "2026-04-30" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.file_name, "tally-vouchers-2026-04-01-to-2026-04-30.xml");
  assert.match(r.body.xml, /<ENVELOPE>/);
  assert.equal(r.body.vouchers, 0);
});

test("a range that is backwards or not a date is refused", async () => {
  assert.equal((await exportCall({ from: "2026-05-01", to: "2026-04-01" })).status, 400);
  assert.equal((await exportCall({ from: "1 April", to: "2026-04-30" })).status, 400);
});
