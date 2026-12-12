// Sets a user's password directly, for example to replace the placeholder password created by
// create-company, or when a user cannot receive the reset email. Optionally sets the user's email,
// which the forgot-password form needs. Signs out the user's existing sessions.
//
// Run (on the server, inside the app container):
//   docker exec -it tforge-app sh -c 'DATABASE_URL=$DATABASE_URL COMPANY_CODE=TEST USERNAME=admin \
//     PASSWORD="your-new-password" EMAIL=admin@example.com \
//     node --experimental-strip-types scripts/set-password.ts'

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
const username = need("USERNAME");
const password = need("PASSWORD");
const email = process.env.EMAIL?.trim().toLowerCase() || null;

if (password.length < 12) {
  console.error("PASSWORD must be at least 12 characters");
  process.exit(2);
}

const db = new pg.Pool({ connectionString: url, max: 2 });
const client = await db.connect();
try {
  await client.query("BEGIN");
  const user = (await client.query(
    `SELECT u.user_id FROM app_user u JOIN company c ON c.company_id = u.company_id
      WHERE c.code = $1 AND u.username = $2 FOR UPDATE OF u`,
    [code, username],
  )).rows[0];
  if (!user) {
    console.error(`no user ${username} in company ${code}; nothing was changed`);
    await client.query("ROLLBACK");
    process.exit(1);
  }
  await client.query(`UPDATE app_user SET password_hash = $2 WHERE user_id = $1`, [user.user_id, await hashPassword(password)]);
  if (email) {
    await client.query(`UPDATE app_user SET email = $2 WHERE user_id = $1`, [user.user_id, email]);
  }
  await client.query(`UPDATE app_session SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [user.user_id]);
  await client.query("COMMIT");
  console.log(`Password updated for ${username} in company ${code}${email ? `; email set to ${email}` : ""}. Existing sign-ins were ended.`);
} catch (err) {
  await client.query("ROLLBACK");
  console.error("failed, nothing was changed:", (err as Error).message);
  process.exit(1);
} finally {
  client.release();
  await db.end();
}
