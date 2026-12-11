// Audit trail for BOM versions (migration 014, rule R12). The company comes from the BOM header.
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";

test("bom audit: creating and amending a draft BOM version writes CREATE and UPDATE rows for the right company", async () => {
  const c = new pg.Client({ connectionString: CONN });
  await c.connect();
  try {
    const tag = randomUUID().slice(0, 8);
    const co = (await c.query(`INSERT INTO company (code, name, state_code) VALUES ($1,'BOM Co','33') RETURNING company_id`, [`BA-${tag}`])).rows[0].company_id as string;
    const user = (await c.query(`INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,$2,'B','x') RETURNING user_id`, [co, `b-${tag}`])).rows[0].user_id as string;
    const cat = (await c.query(`INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1,'FG','Finished','FINISHED') RETURNING category_id`, [co])).rows[0].category_id as string;
    const uom = (await c.query(`INSERT INTO uom (company_id, code) VALUES ($1,'NOS') RETURNING uom_id`, [co])).rows[0].uom_id as string;
    const item = (await c.query(`INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1,'FG-1','Finished one',$2,$3) RETURNING item_id`, [co, cat, uom])).rows[0].item_id as string;
    const bom = (await c.query(`INSERT INTO bom_header (company_id, parent_item_id) VALUES ($1,$2) RETURNING bom_id`, [co, item])).rows[0].bom_id as string;

    await c.query(`SELECT set_config('app.user_id', $1, false)`, [user]);
    const ver = (await c.query(`INSERT INTO bom_version (bom_id, revision) VALUES ($1, 1) RETURNING bom_version_id`, [bom])).rows[0].bom_version_id as string;
    await c.query(`UPDATE bom_version SET effective_from = '2026-04-01' WHERE bom_version_id = $1`, [ver]);

    const rows = (await c.query(
      `SELECT action, company_id, user_id, entity_type FROM audit_log WHERE entity_id = $1 ORDER BY audit_id`,
      [ver],
    )).rows;
    assert.deepEqual(rows.map((r) => r.action), ["CREATE", "UPDATE"]);
    assert.ok(rows.every((r) => r.company_id === co && r.user_id === user && r.entity_type === "bom_version"));
  } finally {
    await c.end();
  }
});
