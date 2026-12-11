// Nightly reconciliation (Stage 1). For every company, checks that the stock balances, the stock values and the
// costing layers agree with the stock ledger. Prints one line per check and exits 1 if any difference is found,
// so that a scheduler or monitoring tool can raise an alert.
//
// Run:  DATABASE_URL=postgresql://... node --experimental-strip-types scripts/reconcile.ts

import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("DATABASE_URL is not set");
  process.exit(2);
}

const db = new pg.Pool({ connectionString: url, max: 2 });
let problems = 0;

const companies = (await db.query(`SELECT company_id, code FROM company ORDER BY code`)).rows;
const checks: { label: string; sql: string }[] = [
  { label: "stock quantity (balances vs ledger)", sql: "reconcile_stock" },
  { label: "stock value (balances vs ledger)", sql: "reconcile_value" },
  { label: "costing layers (layers vs ledger)", sql: "reconcile_layers" },
];

for (const co of companies) {
  for (const check of checks) {
    const rows = (await db.query(`SELECT * FROM ${check.sql}($1)`, [co.company_id])).rows;
    if (rows.length === 0) {
      console.log(`OK    ${co.code}: ${check.label}`);
    } else {
      problems += rows.length;
      console.log(`DIFF  ${co.code}: ${check.label}: ${rows.length} difference(s)`);
      for (const r of rows.slice(0, 20)) console.log(`      ${JSON.stringify(r)}`);
    }
  }
}

await db.end();
console.log(problems === 0 ? "All checks passed." : `${problems} difference(s) found. Investigate before the next day's posting.`);
process.exit(problems === 0 ? 0 : 1);
