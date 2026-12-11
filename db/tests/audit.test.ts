// Audit trail tests (rule R12). Real PostgreSQL. Each test builds its own company.

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";

async function client(): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: CONN });
  await c.connect();
  return c;
}

async function company(c: pg.Client): Promise<{ company: string; user: string }> {
  const tag = randomUUID().slice(0, 8);
  const co = (await c.query(
    `INSERT INTO company (code, name, state_code) VALUES ($1,'Audit Co','33') RETURNING company_id`,
    [`AU-${tag}`],
  )).rows[0].company_id as string;
  const user = (await c.query(
    `INSERT INTO app_user (company_id, username, display_name, password_hash)
     VALUES ($1,$2,'Auditor Test','x') RETURNING user_id`,
    [co, `u-${tag}`],
  )).rows[0].user_id as string;
  return { company: co, user };
}

test("audit: creating a customer writes one CREATE row with the new values", async () => {
  const c = await client();
  try {
    const { company: co, user } = await company(c);
    await c.query("BEGIN");
    await c.query(`SELECT set_config('app.user_id', $1, true)`, [user]);
    const cust = (await c.query(
      `INSERT INTO customer (company_id, code, name) VALUES ($1,'C-1','First Name') RETURNING customer_id`,
      [co],
    )).rows[0].customer_id as string;
    await c.query("COMMIT");

    const rows = (await c.query(
      `SELECT action, entity_type, entity_id, user_id, after_json->>'name' AS name, before_json
         FROM audit_log WHERE company_id=$1 AND entity_id=$2`,
      [co, cust],
    )).rows;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].action, "CREATE");
    assert.equal(rows[0].entity_type, "customer");
    assert.equal(rows[0].user_id, user);
    assert.equal(rows[0].name, "First Name");
    assert.equal(rows[0].before_json, null);
  } finally {
    await c.end();
  }
});

test("audit: an update keeps the old and new values, and the reason from the session", async () => {
  const c = await client();
  try {
    const { company: co, user } = await company(c);
    const cust = (await c.query(
      `INSERT INTO customer (company_id, code, name) VALUES ($1,'C-2','Old Name') RETURNING customer_id`,
      [co],
    )).rows[0].customer_id as string;

    await c.query("BEGIN");
    await c.query(`SELECT set_config('app.user_id', $1, true), set_config('app.reason', 'Customer renamed', true)`, [user]);
    await c.query(`UPDATE customer SET name='New Name' WHERE customer_id=$1`, [cust]);
    await c.query("COMMIT");

    const row = (await c.query(
      `SELECT action, before_json->>'name' AS old_name, after_json->>'name' AS new_name, reason
         FROM audit_log WHERE company_id=$1 AND entity_id=$2 AND action='UPDATE'`,
      [co, cust],
    )).rows[0];
    assert.equal(row.old_name, "Old Name");
    assert.equal(row.new_name, "New Name");
    assert.equal(row.reason, "Customer renamed");
  } finally {
    await c.end();
  }
});

test("audit: a delete is recorded with the removed values", async () => {
  const c = await client();
  try {
    const { company: co, user } = await company(c);
    const cust = (await c.query(
      `INSERT INTO customer (company_id, code, name) VALUES ($1,'C-3','To Remove') RETURNING customer_id`,
      [co],
    )).rows[0].customer_id as string;
    await c.query(`SELECT set_config('app.user_id', $1, false)`, [user]);
    await c.query(`DELETE FROM customer WHERE customer_id=$1`, [cust]);

    const row = (await c.query(
      `SELECT before_json->>'name' AS removed FROM audit_log WHERE company_id=$1 AND entity_id=$2 AND action='DELETE'`,
      [co, cust],
    )).rows[0];
    assert.equal(row.removed, "To Remove");
  } finally {
    await c.end();
  }
});

test("audit: a write without a user still records the change, with user_id empty", async () => {
  const c = await client();
  try {
    const { company: co } = await company(c);
    const cust = (await c.query(
      `INSERT INTO customer (company_id, code, name) VALUES ($1,'C-4','Anonymous') RETURNING customer_id`,
      [co],
    )).rows[0].customer_id as string;
    const row = (await c.query(
      `SELECT user_id FROM audit_log WHERE company_id=$1 AND entity_id=$2`,
      [co, cust],
    )).rows[0];
    assert.equal(row.user_id, null);
  } finally {
    await c.end();
  }
});

test("audit: the audit trail itself cannot be altered", async () => {
  const c = await client();
  try {
    const { company: co } = await company(c);
    await c.query(`INSERT INTO customer (company_id, code, name) VALUES ($1,'C-5','X')`, [co]);
    await assert.rejects(
      c.query(`UPDATE audit_log SET action='NONE' WHERE company_id=$1`, [co]),
      /append-only/,
    );
    await assert.rejects(
      c.query(`DELETE FROM audit_log WHERE company_id=$1`, [co]),
      /append-only/,
    );
  } finally {
    await c.end();
  }
});
