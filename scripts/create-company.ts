// Creates the first company on a fresh server: company, one plant, one financial year, an ADMIN role holding
// every permission, and one admin user. Refuses to run if the company code already exists.
//
// Run (inside the app container or with Node 22):
//   DATABASE_URL=... COMPANY_CODE=TEST COMPANY_NAME="Test Company" STATE_CODE=33 \
//   ADMIN_USER=admin ADMIN_PASSWORD='choose-a-long-password' FY_CODE=2026-27 FY_START=2026-04-01 FY_END=2027-03-31 \
//   node --experimental-strip-types scripts/create-company.ts

import pg from "pg";
import { hashPassword } from "../packages/auth/src/auth.ts";

const need = (name: string): string => {
  const v = process.env[name];
  if (!v) {
    console.error(`${name} is not set`);
    process.exit(2);
  }
  return v;
};

const url = need("DATABASE_URL");
const code = need("COMPANY_CODE");
const name = need("COMPANY_NAME");
const state = need("STATE_CODE");
const adminUser = need("ADMIN_USER");
const adminPassword = need("ADMIN_PASSWORD");
const fyCode = process.env.FY_CODE ?? "2026-27";
const fyStart = process.env.FY_START ?? "2026-04-01";
const fyEnd = process.env.FY_END ?? "2027-03-31";
if (adminPassword.length < 12) {
  console.error("ADMIN_PASSWORD must be at least 12 characters");
  process.exit(2);
}

const db = new pg.Pool({ connectionString: url, max: 2 });
const client = await db.connect();
try {
  await client.query("BEGIN");
  const exists = (await client.query(`SELECT 1 FROM company WHERE code = $1`, [code])).rowCount;
  if (exists) {
    console.error(`company ${code} already exists; nothing was changed`);
    await client.query("ROLLBACK");
    process.exit(1);
  }
  const co = (await client.query(
    `INSERT INTO company (code, name, state_code) VALUES ($1, $2, $3) RETURNING company_id`, [code, name, state])).rows[0].company_id as string;
  const plant = (await client.query(
    `INSERT INTO plant (company_id, code, name, state_code) VALUES ($1, 'P1', 'Plant 1', $2) RETURNING plant_id`, [co, state])).rows[0].plant_id as string;
  await client.query(
    `INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES ($1, $2, $3, $4)`, [co, fyCode, fyStart, fyEnd]);
  const role = (await client.query(
    `INSERT INTO role (company_id, code, name) VALUES ($1, 'ADMIN', 'Administrator') RETURNING role_id`, [co])).rows[0].role_id as string;
  await client.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission`, [role]);
  const user = (await client.query(
    `INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1, $2, $2, $3) RETURNING user_id`,
    [co, adminUser, await hashPassword(adminPassword)])).rows[0].user_id as string;
  await client.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1, $2, $3)`, [user, role, plant]);
  await client.query("COMMIT");
  console.log(`Created company ${code} with plant P1, financial year ${fyCode} and admin user ${adminUser}.`);
} catch (err) {
  await client.query("ROLLBACK");
  console.error("failed; nothing was changed:", (err as Error).message);
  process.exit(1);
} finally {
  client.release();
  await db.end();
}
