// Creates a separate DEMO company for training and for the owner's dashboard. Touches no other company.
// Run on the server (inside the app container, which has DATABASE_URL set):
//   docker compose exec app node --experimental-strip-types scripts/seed-demo.ts
// It prints the demo logins once. Running it again does nothing if the demo company already exists.
import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { hashPassword } from "../packages/auth/src/auth.ts";

export interface DemoLogin { role: string; username: string; password: string }

function password(): string {
  return randomBytes(12).toString("base64url").slice(0, 14);
}

/** Creates the demo company in one transaction. Returns the logins, or null if the company already exists. */
export interface DemoIds { companyId: string; plantId: string; rawStore: string; wipStore: string; fgStore: string; logins: DemoLogin[] }

export async function seedDemo(db: pg.Pool, code = "DEMO"): Promise<DemoIds | null> {
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    const exists = (await c.query(`SELECT 1 FROM company WHERE code = $1`, [code])).rows[0];
    if (exists) {
      await c.query("ROLLBACK");
      return null;
    }
    const companyId = (await c.query(
      `INSERT INTO company (code, name, state_code) VALUES ($1, 'Demo Engineering Works (training data)', '33') RETURNING company_id`,
      [code],
    )).rows[0].company_id as string;

    // Plant U1 with its stores (the client's plant code is U1).
    const plantId = (await c.query(
      `INSERT INTO plant (company_id, code, name, state_code) VALUES ($1, 'U1', 'Unit 1 (demo)', '33') RETURNING plant_id`,
      [companyId],
    )).rows[0].plant_id as string;
    const rawStore = (await c.query(
      `INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1, $2, 'RM-STORE', 'RAW', 'Raw material store') RETURNING warehouse_id`,
      [companyId, plantId],
    )).rows[0].warehouse_id as string;
    const fgStore = (await c.query(
      `INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1, $2, 'FG-STORE', 'FINISHED', 'Finished goods store') RETURNING warehouse_id`,
      [companyId, plantId],
    )).rows[0].warehouse_id as string;
    const wipStore = (await c.query(
      `INSERT INTO warehouse (company_id, plant_id, code, kind, name) VALUES ($1, $2, 'WIP-STORE', 'WIP', 'Work in progress store') RETURNING warehouse_id`,
      [companyId, plantId],
    )).rows[0].warehouse_id as string;

    await c.query(
      `INSERT INTO financial_year (company_id, code, start_date, end_date) VALUES ($1, '2026-27', '2026-04-01', '2027-03-31')`,
      [companyId],
    );

    const uom = (await c.query(`INSERT INTO uom (company_id, code) VALUES ($1, 'NOS') RETURNING uom_id`, [companyId])).rows[0].uom_id as string;
    const fgCat = (await c.query(
      `INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1, 'FG', 'Finished goods', 'FINISHED') RETURNING category_id`,
      [companyId],
    )).rows[0].category_id as string;

    const rmCat = (await c.query(
      `INSERT INTO item_category (company_id, code, name, item_class) VALUES ($1, 'RM', 'Raw materials', 'RAW') RETURNING category_id`,
      [companyId],
    )).rows[0].category_id as string;

    // Raw materials for production, with opening stock at a known cost.
    const raws: Record<string, { itemId: string }> = {};
    for (const r of [
      { code: "STL-ROD", description: "Steel rod 16 mm", cost: "80", qty: "200" },
      { code: "BRG-6204", description: "Bearing 6204", cost: "150", qty: "60" },
    ]) {
      const itemId = (await c.query(
        `INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1, $2, $3, $4, $5) RETURNING item_id`,
        [companyId, r.code, r.description, rmCat, uom],
      )).rows[0].item_id as string;
      raws[r.code] = { itemId };
      await c.query(
        `SELECT post_stock_movement($1, $2, $3, $4, 'RECEIPT_RM', $5, 'RECEIPT', $6, NULL, $6, $7, NULL, false, NULL)`,
        [companyId, plantId, rawStore, itemId, r.qty, randomUUID(), r.cost],
      );
    }

    // Two finished products, with opening stock at a known cost so the demo values are easy to check.
    const products = [
      { code: "HV-100", description: "Hydraulic valve HV-100", cost: "1200" },
      { code: "GB-20", description: "Gear box GB-20", cost: "2500" },
    ];
    for (const p of products) {
      const itemId = (await c.query(
        `INSERT INTO item (company_id, code, description, category_id, base_uom_id) VALUES ($1, $2, $3, $4, $5) RETURNING item_id`,
        [companyId, p.code, p.description, fgCat, uom],
      )).rows[0].item_id as string;
      await c.query(
        `SELECT post_stock_movement($1, $2, $3, $4, 'RECEIPT_FG', 20, 'STOCK_ADJUSTMENT', $5, NULL, $5, $6, NULL, false, NULL)`,
        [companyId, plantId, fgStore, itemId, randomUUID(), p.cost],
      );
    }

    // Two customers: one in the same state (CGST and SGST), one in another state (IGST).
    await c.query(
      `INSERT INTO customer (company_id, code, name, state_code, credit_days) VALUES
         ($1, 'CUST-CBE', 'Coimbatore Auto Parts (same state)', '33', 30),
         ($1, 'CUST-BLR', 'Bengaluru Motors Pvt Ltd (other state)', '29', 45)`,
      [companyId],
    );

    // Roles and logins: owner (all rights, including the dashboard), sales clerk, and approver.
    const roles: Record<string, string> = {};
    for (const [roleCode, name] of [["OWNER", "Owner"], ["SALES", "Sales clerk"], ["APPROVER", "Sales approver"], ["PRODUCTION", "Production planner"], ["STORE", "Store keeper"]]) {
      roles[roleCode] = (await c.query(`INSERT INTO role (company_id, code, name) VALUES ($1, $2, $3) RETURNING role_id`, [companyId, roleCode, name])).rows[0].role_id as string;
    }
    await c.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission`, [roles.OWNER]);
    await c.query(
      `INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN
         ('SALES_ORDER.VIEW','SALES_ORDER.CREATE','DISPATCH.VIEW','DISPATCH.CREATE','INVOICE.VIEW','CUSTOMER.VIEW')`,
      [roles.SALES],
    );
    await c.query(
      `INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN
         ('SALES_ORDER.VIEW','SALES_ORDER.APPROVE','DISPATCH.VIEW','INVOICE.VIEW')`,
      [roles.APPROVER],
    );

    await c.query(
      `INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN
         ('PRODUCTION.VIEW','PRODUCTION.PLAN','PRODUCTION.ENTRY','PRODUCTION.ISSUE','STORE.ISSUE','PRODUCTION.PRODUCE','PRODUCTION.RETURN','PRODUCTION.CLOSE','BOM.VIEW','WAREHOUSE.VIEW','ITEM.VIEW','UOM.VIEW')`,
      [roles.PRODUCTION],
    );
    // Store keeper: confirms material returned from the shop floor, and reads stores and items.
    await c.query(
      `INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code IN
         ('STORE.CONFIRM','STORE.ISSUE','PRODUCTION.VIEW','WAREHOUSE.VIEW','ITEM.VIEW','UOM.VIEW')`,
      [roles.STORE],
    );
    // Remark reasons for short output (the same list migration 050 seeds for existing companies).
    await c.query(
      `INSERT INTO production_remark_reason (company_id, code, label) VALUES
         ($1, 'MATERIAL_DEFECT', 'Material defect'), ($1, 'MACHINE_BREAKDOWN', 'Machine breakdown'),
         ($1, 'OPERATOR_ERROR', 'Operator error'), ($1, 'SHORT_MATERIAL', 'Short material'), ($1, 'OTHER', 'Other (see remark)')`,
      [companyId],
    );

    const logins: DemoLogin[] = [];
    for (const [roleCode, username, display] of [["OWNER", "owner", "Demo owner"], ["SALES", "sales", "Demo sales clerk"], ["APPROVER", "approver", "Demo approver"], ["PRODUCTION", "production", "Demo production planner"], ["STORE", "store", "Demo store keeper"]] as const) {
      const pw = password();
      const userId = (await c.query(
        `INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1, $2, $3, $4) RETURNING user_id`,
        [companyId, username, display, await hashPassword(pw)],
      )).rows[0].user_id as string;
      await c.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1, $2, $3)`, [userId, roles[roleCode], plantId]);
      logins.push({ role: roleCode, username, password: pw });
    }
    // Approved bill of materials for HV-100: 2 steel rods and 1 bearing per valve.
    const hvItemId = (await c.query(`SELECT item_id FROM item WHERE company_id = $1 AND code = 'HV-100'`, [companyId])).rows[0].item_id as string;
    const ownerUserId = (await c.query(`SELECT user_id FROM app_user WHERE company_id = $1 AND username = 'owner'`, [companyId])).rows[0].user_id as string;
    {
      const bomId = (await c.query(`INSERT INTO bom_header (company_id, parent_item_id) VALUES ($1, $2) RETURNING bom_id`, [companyId, hvItemId])).rows[0].bom_id as string;
      // Components are written while the version is a draft (approved versions are locked),
      // then approved through the same database function the app uses.
      const verId = (await c.query(
        `INSERT INTO bom_version (bom_id, revision, status) VALUES ($1, 1, 'DRAFT') RETURNING bom_version_id`,
        [bomId],
      )).rows[0].bom_version_id as string;
      await c.query(
        `INSERT INTO bom_component (bom_version_id, line_no, component_item_id, qty_per_unit, uom_id) VALUES
           ($1, 1, $2, 2, $4), ($1, 2, $3, 1, $4)`,
        [verId, raws["STL-ROD"].itemId, raws["BRG-6204"].itemId, uom],
      );
      await c.query(`INSERT INTO approval_grant (company_id, user_id, approval_type, granted_by) VALUES ($1, $2, 'BOM', $2)`, [companyId, ownerUserId]);
      await c.query(`SELECT approve_bom_version($1, $2)`, [verId, ownerUserId]);
    }

    await c.query("COMMIT");
    return { companyId, plantId, rawStore, wipStore, fgStore, logins };
  } catch (err) {
    await c.query("ROLLBACK");
    throw err;
  } finally {
    c.release();
  }
}

// Run directly (not when imported by a test).
if (process.argv[1]?.endsWith("seed-demo.ts")) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error("DATABASE_URL is not set");
    process.exit(1);
  }
  const db = new pg.Pool({ connectionString: url });
  // Optional company code: node scripts/seed-demo.ts DEMO2 creates a second demo beside DEMO.
  const code = (process.argv[2] ?? "DEMO").trim().toUpperCase() || "DEMO";
  const result = await seedDemo(db, code);
  if (!result) {
    console.log(`The ${code} company already exists. Nothing was changed.`);
  } else {
    console.log(`Demo company ${code} created. Save these logins now; they are shown only once.`);
    for (const l of result.logins) console.log(`${l.role.padEnd(9)} username: ${l.username}   password: ${l.password}`);
    console.log(`Company code for login: ${code}. Owner dashboard: open the app with /?screen=owner at the end of its web address.`);
  }
  await db.end();
}
