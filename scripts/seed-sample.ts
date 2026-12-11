// DEVELOPMENT ONLY. Creates a clearly marked SAMPLE company so the screens can be tried.
// Not for production: production data is entered through the app, never seeded from here.
// Usage: DATABASE_URL=... node --experimental-strip-types scripts/seed-sample.ts

import pg from "pg";
import { hashPassword } from "../packages/auth/src/auth.ts";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");

const db = new pg.Pool({ connectionString: url, max: 2 });
const CODE = "SAMPLE-CO";
const PASSWORD = "sample-pass-123";

async function main(): Promise<void> {
  if ((await db.query(`SELECT 1 FROM company WHERE code=$1`, [CODE])).rowCount) {
    console.log(`Sample company ${CODE} already exists; nothing changed.`);
    return;
  }
  const company = (await db.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'SAMPLE Company (test data)','33') RETURNING company_id`, [CODE])).rows[0].company_id;
  const plant = (await db.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','SAMPLE Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id;
  const uom = (await db.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id;
  const cat = (await db.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','SAMPLE Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id;
  await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'SAMPLE-LH-100','SAMPLE Lamp holder',$2,$3)`, [company, cat, uom]);
  await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'SAMPLE-RAW','RAW','SAMPLE Raw store')`, [company, plant]);
  await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'SAMPLE-REJ','REJECTED','SAMPLE Rejected store')`, [company, plant]);
  await db.query(`INSERT INTO supplier (company_id,code,name) VALUES ($1,'SAMPLE-S1','SAMPLE Supplier One')`, [company]);

  const perms = ["INSPECTION.CREATE", "INSPECTION.POST", "PURCHASE_RETURN.CREATE", "PURCHASE_RETURN.VIEW",
                 "ITEM.VIEW", "WAREHOUSE.VIEW", "SUPPLIER.VIEW"];
  const role = (await db.query(`INSERT INTO role (company_id,code,name) VALUES ($1,'SAMPLE_BUYER','SAMPLE buyer') RETURNING role_id`, [company])).rows[0].role_id;
  await db.query(`INSERT INTO role_permission (role_id, permission_id) SELECT $1, permission_id FROM permission WHERE code = ANY($2)`, [role, perms]);
  const user = (await db.query(
    `INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'sample','SAMPLE user',$2) RETURNING user_id`,
    [company, await hashPassword(PASSWORD)])).rows[0].user_id;
  await db.query(`INSERT INTO user_role_plant (user_id, role_id, plant_id) VALUES ($1,$2,$3)`, [user, role, plant]);

  // Opening receipt so the screens have stock to inspect: 15,000 at 26,250 (the MIC-17/0671 example).
  await db.query(`SELECT set_config('app.user_id', $1, false)`, [user]);
  const wh = (await db.query(`SELECT warehouse_id FROM warehouse WHERE company_id=$1 AND kind='RAW'`, [company])).rows[0].warehouse_id;
  const it = (await db.query(`SELECT item_id FROM item WHERE company_id=$1`, [company])).rows[0].item_id;
  await db.query(`SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',15000,'SAMPLE_RECEIPT',gen_random_uuid(),NULL,gen_random_uuid(),NULL,$5,false,26250)`,
    [company, plant, wh, it, user]);
  // Consistency check: the stock layers must agree with the balances (see migration 008).
  const layerDiffs = await db.query(`SELECT * FROM reconcile_layers($1)`, [company]);
  if (layerDiffs.rowCount) throw new Error(`sample stock does not reconcile (${layerDiffs.rowCount} rows)`);
  console.log(`Sample company ${CODE} ready. Sign in with company code ${CODE}, user name "sample", password "${PASSWORD}".`);
}

main().then(() => db.end()).catch((err) => { console.error(err); process.exit(1); });
