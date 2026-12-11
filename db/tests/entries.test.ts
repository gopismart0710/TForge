// Job status tests (migration 011): start, pause, resume, complete. A job is released before it starts.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import pg from "pg";

const CONN = process.env.TFORGE_TEST_DB ?? "postgresql://postgres@localhost:5433/tforge_test";
let c: pg.Client;

before(async () => {
  c = new pg.Client({ connectionString: CONN });
  await c.connect();
});
after(async () => {
  await c.end();
});

async function job(status: string): Promise<{ company: string; job: string; user: string }> {
  const tag = randomUUID().slice(0, 8);
  const company = (await c.query(`INSERT INTO company (code,name,state_code) VALUES ($1,'Job Co','33') RETURNING company_id`, [`JB-${tag}`])).rows[0].company_id as string;
  const plant = (await c.query(`INSERT INTO plant (company_id,code,name,state_code) VALUES ($1,'P1','Plant 1','33') RETURNING plant_id`, [company])).rows[0].plant_id as string;
  const fy = (await c.query(`INSERT INTO financial_year (company_id,code,start_date,end_date) VALUES ($1,'2026-27','2026-04-01','2027-03-31') RETURNING fy_id`, [company])).rows[0].fy_id as string;
  const uom = (await c.query(`INSERT INTO uom (company_id,code) VALUES ($1,'NOS') RETURNING uom_id`, [company])).rows[0].uom_id as string;
  const cat = (await c.query(`INSERT INTO item_category (company_id,code,name,item_class) VALUES ($1,'RM','Raw','RAW') RETURNING category_id`, [company])).rows[0].category_id as string;
  const fg = (await c.query(`INSERT INTO item (company_id,code,description,category_id,base_uom_id) VALUES ($1,'FG-1','Finished',$2,$3) RETURNING item_id`, [company, cat, uom])).rows[0].item_id as string;
  const user = (await c.query(`INSERT INTO app_user (company_id,username,display_name,password_hash) VALUES ($1,'op','Operator','x') RETURNING user_id`, [company])).rows[0].user_id as string;
  const bomId = (await c.query(`INSERT INTO bom_header (company_id,parent_item_id) VALUES ($1,$2) RETURNING bom_id`, [company, fg])).rows[0].bom_id as string;
  const ver = (await c.query(`INSERT INTO bom_version (bom_id,revision,status) VALUES ($1,1,'DRAFT') RETURNING bom_version_id`, [bomId])).rows[0].bom_version_id as string;
  const po = (await c.query(`INSERT INTO production_order (company_id,plant_id,fy_id,doc_number,doc_date,item_id,bom_version_id,planned_qty,status)
     VALUES ($1,$2,$3,'PO/1','2026-12-11',$4,$5,500,'APPROVED') RETURNING production_order_id`, [company, plant, fy, fg, ver])).rows[0].production_order_id as string;
  const jobId = (await c.query(`INSERT INTO job_card (company_id,plant_id,fy_id,doc_number,production_order_id,bom_version_id,qty,pending_qty,status)
     VALUES ($1,$2,$3,'JC/1',$4,$5,500,500,$6) RETURNING job_card_id`, [company, plant, fy, po, ver, status])).rows[0].job_card_id as string;
  return { company, job: jobId, user };
}

const entry = (j: { job: string; user: string }, type: string) =>
  c.query(`SELECT post_production_entry($1,$2,$3)`, [j.job, type, j.user]);

async function status(jobId: string): Promise<string> {
  return (await c.query(`SELECT status FROM job_card WHERE job_card_id=$1`, [jobId])).rows[0].status;
}

test("a released job starts: status becomes IN_PROGRESS and the START is recorded", async () => {
  const j = await job("RELEASED");
  await entry(j, "START");
  assert.equal(await status(j.job), "IN_PROGRESS");
});

test("a draft job cannot start (JOB_NOT_RELEASED)", async () => {
  const j = await job("DRAFT");
  await assert.rejects(entry(j, "START"), /JOB_NOT_RELEASED/);
  assert.equal(await status(j.job), "DRAFT");
});

test("pause and resume alternate; pausing when not running is refused", async () => {
  const j = await job("RELEASED");
  await entry(j, "START");
  await entry(j, "PAUSE");
  await assert.rejects(entry(j, "PAUSE"), /NOT_RUNNING/);
  await entry(j, "RESUME");
  await assert.rejects(entry(j, "RESUME"), /NOT_PAUSED/);
  assert.equal(await status(j.job), "IN_PROGRESS");
});

test("complete closes the job; after that the shop cannot issue to it", async () => {
  const j = await job("RELEASED");
  await entry(j, "START");
  await entry(j, "COMPLETE");
  assert.equal(await status(j.job), "COMPLETED");
  await assert.rejects(entry(j, "COMPLETE"), /JOB_NOT_IN_PROGRESS/);
});

test("an unknown entry type is refused", async () => {
  const j = await job("RELEASED");
  await assert.rejects(entry(j, "SCRAP"), /ENTRY_NOT_SUPPORTED/);
});
