// Database consistency tests (Stage 1). Runs against a real PostgreSQL database.
// Each test builds its own company, so tests do not depend on each other.
// Connection: TFORGE_TEST_DB, default postgresql://postgres@localhost:5433/tforge_test

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";

let admin: pg.Client;

before(async () => {
  admin = new pg.Client({ connectionString: CONN });
  await admin.connect();
});

after(async () => {
  await admin.end();
});

async function client(): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: CONN });
  await c.connect();
  return c;
}

interface World {
  company: string;
  plant: string;
  fy: string;
  rawWh: string;
  fgWh: string;
  item: string;
  uom: string;
  customer: string;
}

/** Builds a company, plant, open financial year, warehouses, UOM, item and customer. */
async function world(c: pg.Client, fyCode = "2026-27"): Promise<World> {
  const tag = randomUUID().slice(0, 8);
  const company = (await c.query(
    `INSERT INTO company (code, name, state_code) VALUES ($1, 'Test Co', '33') RETURNING company_id`,
    [`CO-${tag}`],
  )).rows[0].company_id;
  const plant = (await c.query(
    `INSERT INTO plant (company_id, code, name, state_code) VALUES ($1, 'P1', 'Plant 1', '33') RETURNING plant_id`,
    [company],
  )).rows[0].plant_id;
  const fy = (await c.query(
    `INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES ($1, $2, '2026-04-01', '2027-03-31') RETURNING fy_id`,
    [company, fyCode],
  )).rows[0].fy_id;
  const uom = (await c.query(
    `INSERT INTO uom (company_id, code) VALUES ($1, 'NOS') RETURNING uom_id`,
    [company],
  )).rows[0].uom_id;
  const cat = (await c.query(
    `INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1, 'RM', 'Raw', 'RAW') RETURNING category_id`,
    [company],
  )).rows[0].category_id;
  const item = (await c.query(
    `INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1, 'ITM-1', 'Lamp holder', $2, $3) RETURNING item_id`,
    [company, cat, uom],
  )).rows[0].item_id;
  const rawWh = (await c.query(
    `INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1, $2, 'RAW', 'RAW', 'Raw store') RETURNING warehouse_id`,
    [company, plant],
  )).rows[0].warehouse_id;
  const fgWh = (await c.query(
    `INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1, $2, 'FG', 'FINISHED', 'Finished goods') RETURNING warehouse_id`,
    [company, plant],
  )).rows[0].warehouse_id;
  const customer = (await c.query(
    `INSERT INTO customer (company_id, code, name) VALUES ($1, 'C-1', 'Customer One') RETURNING customer_id`,
    [company],
  )).rows[0].customer_id;
  return { company, plant, fy, rawWh, fgWh, item, uom, customer };
}

/** Posts one stock movement with a fresh posting key. */
function post(
  c: pg.Client,
  w: World,
  warehouse: string,
  type: string,
  qty: string,
  key = randomUUID(),
  allowNegative = false,
) {
  return c.query(
    `SELECT post_stock_movement($1,$2,$3,$4,$5,$6::numeric,'TEST',$7,NULL,$8,NULL,NULL,$9)`,
    [w.company, w.plant, warehouse, w.item, type, qty, randomUUID(), key, allowNegative],
  );
}

async function onHand(c: pg.Client, warehouse: string, item: string): Promise<string> {
  const r = await c.query(
    `SELECT on_hand_qty::text FROM stock_balance WHERE warehouse_id=$1 AND item_id=$2`,
    [warehouse, item],
  );
  return r.rows[0]?.on_hand_qty ?? "0";
}

async function expectError(promise: Promise<unknown>, pattern: RegExp): Promise<void> {
  await assert.rejects(promise, (err: Error & { message: string }) => {
    assert.match(err.message, pattern);
    return true;
  });
}

// ------------------------------------------------------------
// Document numbering (R5)
// ------------------------------------------------------------

test("numbering: sequential within a financial year, with the FY code in the number", async () => {
  const c = await client();
  try {
    const w = await world(c);
    const numbers: string[] = [];
    for (let i = 0; i < 3; i++) {
      numbers.push((await c.query(`SELECT next_doc_number($1,$2,$3,'SO','SO') AS n`, [w.company, w.plant, w.fy])).rows[0].n);
    }
    assert.deepEqual(numbers, ["SO/2026-27/0001", "SO/2026-27/0002", "SO/2026-27/0003"]);
  } finally {
    await c.end();
  }
});

test("numbering: 20 concurrent callers receive 20 distinct numbers (no duplicates)", async () => {
  const setup = await client();
  const w = await world(setup);
  await setup.end();

  const callers = await Promise.all(
    Array.from({ length: 20 }, async () => {
      const c = await client();
      try {
        const r = await c.query(`SELECT next_doc_number($1,$2,$3,'JC') AS n`, [w.company, w.plant, w.fy]);
        return r.rows[0].n as string;
      } finally {
        await c.end();
      }
    }),
  );
  assert.equal(new Set(callers).size, 20);
});

test("R5: a duplicate document number in the same company, plant and FY is rejected", async () => {
  const c = await client();
  try {
    const w = await world(c);
    const insert = () => c.query(
      `INSERT INTO sales_order (company_id, plant_id, fy_id, doc_number, doc_date, order_type, customer_id)
       VALUES ($1,$2,$3,'SO/2026-27/0001','2026-12-11','REGULAR',$4)`,
      [w.company, w.plant, w.fy, w.customer],
    );
    await insert();
    await expectError(insert(), /unique|duplicate/i);
  } finally {
    await c.end();
  }
});

// ------------------------------------------------------------
// Stock posting (R2, R4, R10, R15)
// ------------------------------------------------------------

test("stock: receipt then issue updates balance; ledger reconciles to zero difference", async () => {
  const c = await client();
  try {
    const w = await world(c);
    await post(c, w, w.rawWh, "RECEIPT_RM", "100");
    await post(c, w, w.rawWh, "ISSUE_PROD", "40");
    assert.equal(await onHand(c, w.rawWh, w.item), "60.000");
    const diffs = await c.query(`SELECT * FROM reconcile_stock($1)`, [w.company]);
    assert.equal(diffs.rowCount, 0);
  } finally {
    await c.end();
  }
});

test("R2: issue beyond available stock is refused with R2_STOCK_SHORT", async () => {
  const c = await client();
  try {
    const w = await world(c);
    await post(c, w, w.rawWh, "RECEIPT_RM", "10");
    await expectError(post(c, w, w.rawWh, "ISSUE_PROD", "11"), /R2_STOCK_SHORT/);
    assert.equal(await onHand(c, w.rawWh, w.item), "10.000");
  } finally {
    await c.end();
  }
});

test("R2: reserved stock is not available for issue", async () => {
  const c = await client();
  try {
    const w = await world(c);
    await post(c, w, w.fgWh, "RECEIPT_FG", "100");
    await c.query(
      `UPDATE stock_balance SET reserved_qty = 80 WHERE warehouse_id=$1 AND item_id=$2`,
      [w.fgWh, w.item],
    );
    await expectError(post(c, w, w.fgWh, "ISSUE_DISPATCH", "30"), /R2_STOCK_SHORT/);
    await post(c, w, w.fgWh, "ISSUE_DISPATCH", "20");
    assert.equal(await onHand(c, w.fgWh, w.item), "80.000");
  } finally {
    await c.end();
  }
});

test("R4: the same posting key cannot be posted twice", async () => {
  const c = await client();
  try {
    const w = await world(c);
    const key = randomUUID();
    await post(c, w, w.rawWh, "RECEIPT_RM", "5", key);
    await expectError(post(c, w, w.rawWh, "RECEIPT_RM", "5", key), /unique|duplicate/i);
    assert.equal(await onHand(c, w.rawWh, w.item), "5.000");
  } finally {
    await c.end();
  }
});

test("R15: a failed step rolls back the whole posting (no partial ledger, no balance change)", async () => {
  const c = await client();
  try {
    const w = await world(c);
    await post(c, w, w.rawWh, "RECEIPT_RM", "10");
    await c.query("BEGIN");
    await post(c, w, w.rawWh, "RECEIPT_RM", "50");
    await expectError(post(c, w, w.rawWh, "ISSUE_PROD", "999"), /R2_STOCK_SHORT/);
    await c.query("ROLLBACK");
    assert.equal(await onHand(c, w.rawWh, w.item), "10.000");
    const rows = await c.query(
      `SELECT count(*)::int AS n FROM stock_ledger WHERE company_id=$1`,
      [w.company],
    );
    assert.equal(rows.rows[0].n, 1);
  } finally {
    await c.end();
  }
});

test("stock: an unsupported movement type is refused", async () => {
  const c = await client();
  try {
    const w = await world(c);
    await expectError(post(c, w, w.rawWh, "MAGIC", "1"), /not supported/);
  } finally {
    await c.end();
  }
});

test("C8: the stock ledger is append-only (UPDATE and DELETE refused)", async () => {
  const c = await client();
  try {
    const w = await world(c);
    await post(c, w, w.rawWh, "RECEIPT_RM", "3");
    await expectError(c.query(`UPDATE stock_ledger SET qty_in = 999 WHERE company_id=$1`, [w.company]), /append-only/);
    await expectError(c.query(`DELETE FROM stock_ledger WHERE company_id=$1`, [w.company]), /append-only/);
  } finally {
    await c.end();
  }
});

test("C7: reconciliation detects a balance changed outside the posting function", async () => {
  const c = await client();
  try {
    const w = await world(c);
    await post(c, w, w.rawWh, "RECEIPT_RM", "20");
    await c.query(
      `UPDATE stock_balance SET on_hand_qty = on_hand_qty + 5 WHERE warehouse_id=$1 AND item_id=$2`,
      [w.rawWh, w.item],
    );
    const diffs = await c.query(`SELECT difference::text FROM reconcile_stock($1)`, [w.company]);
    assert.equal(diffs.rowCount, 1);
    assert.equal(diffs.rows[0].difference, "5.000");
  } finally {
    await c.end();
  }
});

// ------------------------------------------------------------
// Quality (R7), financial year (R14), BOM immutability (R11)
// ------------------------------------------------------------

test("R7: accepted + rejected must equal inspected (CHECK constraint)", async () => {
  const c = await client();
  try {
    const w = await world(c);
    const insert = (accepted: string, rejected: string) => c.query(
      `INSERT INTO inspection (company_id, plant_id, inspection_type, item_id, source_doc_type, source_doc_id,
                               inspected_qty, accepted_qty, rejected_qty)
       VALUES ($1,$2,'INCOMING',$3,'MIC',$4,15000,$5,$6)`,
      [w.company, w.plant, w.item, randomUUID(), accepted, rejected],
    );
    // Legacy example: 15,000 received, 10,000 accepted, 5,000 rejected
    await insert("10000", "5000");
    await expectError(insert("10000", "4000"), /check constraint|violates/i);
  } finally {
    await c.end();
  }
});

test("R14: no new sales order in a closed financial year", async () => {
  const c = await client();
  try {
    const w = await world(c, "2025-26");
    await c.query(`UPDATE financial_year SET status='CLOSED' WHERE fy_id=$1`, [w.fy]);
    await expectError(
      c.query(
        `INSERT INTO sales_order (company_id, plant_id, fy_id, doc_number, doc_date, order_type, customer_id)
         VALUES ($1,$2,$3,'SO/2025-26/0001','2025-06-01','REGULAR',$4)`,
        [w.company, w.plant, w.fy, w.customer],
      ),
      /closed/,
    );
  } finally {
    await c.end();
  }
});

test("R11: an approved BOM version and its components cannot be changed or deleted", async () => {
  const c = await client();
  try {
    const w = await world(c);
    const bom = (await c.query(
      `INSERT INTO bom_header (company_id, parent_item_id) VALUES ($1,$2) RETURNING bom_id`,
      [w.company, w.item],
    )).rows[0].bom_id;
    const ver = (await c.query(
      `INSERT INTO bom_version (bom_id, revision, status) VALUES ($1, 0, 'DRAFT') RETURNING bom_version_id`,
      [bom],
    )).rows[0].bom_version_id;
    await c.query(
      `INSERT INTO bom_component (bom_version_id, line_no, component_item_id, qty_per_unit, uom_id)
       VALUES ($1,1,$2,1,$3)`,
      [ver, w.item, w.uom],
    );
    await c.query(
      `UPDATE bom_version SET status='APPROVED', approved_at=now() WHERE bom_version_id=$1`,
      [ver],
    );
    await expectError(
      c.query(`UPDATE bom_version SET status='DRAFT' WHERE bom_version_id=$1`, [ver]),
      /cannot be changed/,
    );
    await expectError(
      c.query(`DELETE FROM bom_version WHERE bom_version_id=$1`, [ver]),
      /cannot be changed/,
    );
    await expectError(
      c.query(`INSERT INTO bom_component (bom_version_id, line_no, component_item_id, qty_per_unit, uom_id)
               VALUES ($1,2,$2,1,$3)`, [ver, w.item, w.uom]),
      /locked/,
    );
  } finally {
    await c.end();
  }
});

test("invoice identity: line totals and header totals are stored and must agree (CHECK)", async () => {
  const c = await client();
  try {
    const w = await world(c);
    const so = (await c.query(
      `INSERT INTO sales_order (company_id, plant_id, fy_id, doc_number, doc_date, order_type, customer_id)
       VALUES ($1,$2,$3,'SO/2026-27/0100','2026-12-11','REGULAR',$4) RETURNING sales_order_id`,
      [w.company, w.plant, w.fy, w.customer],
    )).rows[0].sales_order_id;
    const sol = (await c.query(
      `INSERT INTO sales_order_line (sales_order_id, line_no, item_id, uom_id, ordered_qty, rate, line_value, tax_rate_pct, dispatched_qty)
       VALUES ($1,1,$2,$3,1500,0.3500,525.00,28,1000) RETURNING sales_order_line_id`,
      [so, w.item, w.uom],
    )).rows[0].sales_order_line_id;
    const inv = (await c.query(
      `INSERT INTO sales_invoice (company_id, plant_id, fy_id, doc_number, doc_date, customer_id,
                                  taxable_value, tax_value, net_value)
       VALUES ($1,$2,$3,'SI/2026-27/0001','2026-12-11',$4,350.00,98.00,448.00) RETURNING sales_invoice_id`,
      [w.company, w.plant, w.fy, w.customer],
    )).rows[0].sales_invoice_id;
    await c.query(
      `INSERT INTO sales_invoice_line (sales_invoice_id, line_no, sales_order_line_id, item_id, qty, rate,
                                       taxable_value, tax_rate_pct, tax_value, line_total)
       VALUES ($1,1,$2,$3,1000,0.3500,350.00,28,98.00,448.00)`,
      [inv, sol, w.item],
    );
    // R6 is enforced by the posting engine. This check covers the stored totals only.
    await expectError(
      c.query(
        `INSERT INTO sales_invoice_line (sales_invoice_id, line_no, sales_order_line_id, item_id, qty, rate,
                                         taxable_value, tax_rate_pct, tax_value, line_total)
         VALUES ($1,2,$2,$3,1,1,1.00,28,0.28,9.99)`,
        [inv, sol, w.item],
      ),
      /check constraint|violates/i,
    );
  } finally {
    await c.end();
  }
});

after(async () => {
  // Leave the test database in place for inspection; nothing to clean up.
});
