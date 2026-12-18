// DEVELOPMENT ONLY. Adds a SAMPLE released job card to the SAMPLE company so the shop-floor screen can be tried.
// Safe to run more than once: it adds nothing if the sample job already exists.
// Usage: DATABASE_URL=... node --experimental-strip-types scripts/seed-sample-job.ts

import pg from "pg";

const url = process.env.DATABASE_URL;
if (!url) throw new Error("DATABASE_URL is not set");
const db = new pg.Pool({ connectionString: url, max: 2 });

async function main(): Promise<void> {
  const co = await db.query(`SELECT company_id FROM company WHERE code='SAMPLE-CO'`);
  if (co.rowCount === 0) throw new Error("run scripts/seed-sample.ts first");
  const company = co.rows[0].company_id as string;

  const plant = (await db.query(`SELECT plant_id FROM plant WHERE company_id=$1 LIMIT 1`, [company])).rows[0].plant_id;
  // Finished-goods store for production output (added once, even if the job already exists).
  if (!(await db.query(`SELECT 1 FROM warehouse WHERE company_id=$1 AND code='SAMPLE-FG'`, [company])).rowCount) {
    await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'SAMPLE-FG','FINISHED','SAMPLE Finished goods')`, [company, plant]);
  }
  await db.query(`INSERT INTO role_permission (role_id, permission_id)
      SELECT r.role_id, p.permission_id FROM role r, permission p
       WHERE r.company_id=$1 AND r.code='SAMPLE_BUYER'
         AND p.code IN ('PRODUCTION.VIEW','PRODUCTION.ENTRY','PRODUCTION.ISSUE','STORE.ISSUE','PRODUCTION.RETURN','PRODUCTION.PRODUCE','WAREHOUSE.VIEW','ITEM.VIEW')
       ON CONFLICT DO NOTHING`, [company]);
  if ((await db.query(`SELECT 1 FROM job_card WHERE company_id=$1 AND doc_number='SAMPLE-JC-1'`, [company])).rowCount) {
    console.log("Sample job SAMPLE-JC-1 already exists; permissions and stores checked.");
    return;
  }
  const fy = (await db.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'SAMPLE-FY','2026-04-01','2027-03-31')
                              ON CONFLICT (company_id, code) DO UPDATE SET code = EXCLUDED.code RETURNING fy_id`, [company])).rows[0].fy_id;
  const uom = (await db.query(`SELECT uom_id FROM uom WHERE company_id=$1 LIMIT 1`, [company])).rows[0].uom_id;
  const fg = (await db.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id)
      SELECT $1,'SAMPLE-FG-1','SAMPLE Finished harness',category_id,$2 FROM item WHERE company_id=$1 LIMIT 1 RETURNING item_id`, [company, uom])).rows[0].item_id;
  const comp = (await db.query(`SELECT item_id FROM item WHERE company_id=$1 AND code='SAMPLE-LH-100'`, [company])).rows[0].item_id;
  await db.query(`INSERT INTO warehouse (company_id,plant_id,code,kind,name) VALUES ($1,$2,'SAMPLE-WIP','WIP','SAMPLE Shop floor (WIP)')
                  ON CONFLICT DO NOTHING`, [company, plant]);

  const bom = (await db.query(`INSERT INTO bom_header (company_id,parent_item_id) VALUES ($1,$2) RETURNING bom_id`, [company, fg])).rows[0].bom_id;
  const ver = (await db.query(`INSERT INTO bom_version (bom_id,revision,status) VALUES ($1,1,'DRAFT') RETURNING bom_version_id`, [bom])).rows[0].bom_version_id;
  const po = (await db.query(`INSERT INTO production_order (company_id,plant_id,fy_id,doc_number,doc_date,item_id,bom_version_id,planned_qty,status)
      VALUES ($1,$2,$3,'SAMPLE-PO-1','2026-12-11',$4,$5,500,'APPROVED') RETURNING production_order_id`, [company, plant, fy, fg, ver])).rows[0].production_order_id;
  const job = (await db.query(`INSERT INTO job_card (company_id,plant_id,fy_id,doc_number,production_order_id,bom_version_id,qty,pending_qty,status)
      VALUES ($1,$2,$3,'SAMPLE-JC-1',$4,$5,500,500,'RELEASED') RETURNING job_card_id`, [company, plant, fy, po, ver])).rows[0].job_card_id;
  await db.query(`INSERT INTO job_card_material (job_card_id,component_item_id,uom_id,qty_per_unit,required_qty) VALUES ($1,$2,$3,3,1500)`, [job, comp, uom]);

  console.log("Sample job SAMPLE-JC-1 (released, 500 units, 1,500 of SAMPLE-LH-100) added.");
}

main().then(() => db.end()).catch((err) => { console.error(err); process.exit(1); });
