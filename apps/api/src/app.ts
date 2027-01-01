// TForge REST API (v1). Built on node:http with no framework, so the surface stays small and auditable.
// Master data resources share one code path: same validation, permissions, audit trail and idempotency.
// Every write runs in one transaction that first records the acting user (for the audit trigger).

import { createHash, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve, sep } from "node:path";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Pool, PoolClient } from "pg";
import { AuthError, authenticate, can, hashPassword, login, logout, type Session } from "../../../packages/auth/src/auth.ts";
import { sendMail } from "../../../packages/mail/src/mail.ts";
import { Dec } from "../../../packages/calc/src/decimal.ts";
import { lineValue, taxValue, invoiceTotals, gstSplit, MONEY_SCALE, type RoundingPolicy } from "../../../packages/calc/src/rules.ts";

type Json = Record<string, unknown> | unknown[] | null;

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ------------------------------------------------------------
// Master data resources
// Table and column names come only from this configuration, never from the request.
// ------------------------------------------------------------

type FieldSpec =
  | { name: string; kind: "text"; required?: boolean }
  | { name: string; kind: "int"; required?: boolean; min?: number; max?: number }
  | { name: string; kind: "bool" }
  | { name: string; kind: "enum"; values: string[]; required?: boolean }
  | { name: string; kind: "ref"; table: string; pk: string; required?: boolean }
  | { name: string; kind: "date"; required?: boolean };

interface Resource {
  path: string;
  table: string;
  idColumn: string;
  permission: string; // prefix, e.g. CUSTOMER -> CUSTOMER.VIEW and CUSTOMER.CREATE
  fields: FieldSpec[];
  /** When set, the code is generated on create: this prefix plus a counter (030). */
  autoCode?: string;
  /** Digits in the counter part of an automatic code. Defaults to four. */
  autoPad?: number;
  /** When set, two records in the same company cannot have the same name (ignoring case and extra spaces). */
  uniqueName?: boolean;
}

/** Company settings. Not a list resource: the company is changed through /company only. */
const companyResource: Resource = {
  path: "company", table: "company", idColumn: "company_id", permission: "COMPANY",
  fields: [
    { name: "name", kind: "text", required: true },
    { name: "gstin", kind: "text" },
    { name: "pan", kind: "text" },
    { name: "state_code", kind: "text", required: true },
    { name: "rounding_mode", kind: "enum", values: ["PAISE", "RUPEE"] },
    { name: "valuation_method", kind: "enum", values: ["FIFO", "WEIGHTED_AVG"] },
    { name: "tracking_mode", kind: "enum", values: ["NONE", "BATCH", "SERIAL", "BOTH"] },
    { name: "use_warehouses", kind: "bool" },
  ],
};

/** With warehouses switched off, each active plant holds one default warehouse per kind (DEF-RAW, DEF-WIP ...). Safe to repeat. */
async function ensureDefaultWarehouses(c: PoolClient, companyId: string): Promise<void> {
  await c.query(
    `INSERT INTO warehouse (company_id, plant_id, code, kind, name)
     SELECT p.company_id, p.plant_id, 'DEF-' || k, k, 'Default ' || lower(k)
       FROM plant p CROSS JOIN unnest(ARRAY['RAW','PRODUCTION','WIP','FINISHED','REJECTED','SCRAP','VENDOR']::text[]) AS k
      WHERE p.company_id = $1 AND p.is_active
     ON CONFLICT (company_id, plant_id, code) DO NOTHING`,
    [companyId],
  );
}

async function warehousesOff(c: PoolClient, companyId: string): Promise<boolean> {
  return (await c.query(`SELECT NOT use_warehouses AS off FROM company WHERE company_id = $1`, [companyId])).rows[0]?.off === true;
}

const resources: Resource[] = [
  {
    path: "plants", table: "plant", idColumn: "plant_id", permission: "PLANT",
    fields: [
      { name: "code", kind: "text", required: true },
      { name: "name", kind: "text", required: true },
      { name: "address", kind: "text" },
      { name: "state_code", kind: "text", required: true },
      { name: "is_active", kind: "bool" },
    ],
  },
  {
    path: "item-categories", table: "item_category", idColumn: "category_id", permission: "CATEGORY",
    fields: [
      { name: "code", kind: "text", required: true },
      { name: "name", kind: "text", required: true },
      { name: "item_class", kind: "enum", required: true,
        values: ["RAW", "SEMI_FINISHED", "FINISHED", "CONSUMABLE", "TOOL", "PACKING", "SERVICE", "SCRAP", "CUSTOMER_ITEM"] },
    ],
  },
  {
    path: "financial-years", table: "financial_year", idColumn: "fy_id", permission: "FY",
    fields: [
      { name: "code", kind: "text", required: true },
      { name: "start_date", kind: "date", required: true },
      { name: "end_date", kind: "date", required: true },
    ],
  },
  {
    path: "customers", table: "customer", idColumn: "customer_id", permission: "CUSTOMER", uniqueName: true,
    fields: [
      { name: "is_active", kind: "bool" },
      { name: "code", kind: "text", required: true },
      { name: "name", kind: "text", required: true },
      { name: "gstin", kind: "text" },
      { name: "pan", kind: "text" },
      { name: "state_code", kind: "text" },
      { name: "credit_days", kind: "int", min: 0 },
      { name: "address_line1", kind: "text" },
      { name: "address_line2", kind: "text" },
      { name: "city", kind: "text" },
      { name: "pincode", kind: "text" },
    ],
  },
  {
    // Point 3: any number of bill-to and ship-to addresses per customer; one default of each kind.
    path: "customer-addresses", table: "customer_address", idColumn: "address_id", permission: "CUSTOMER", uniqueName: false,
    fields: [
      { name: "customer_id", kind: "ref", table: "customer", pk: "customer_id", required: true },
      { name: "kind", kind: "enum", required: true, values: ["BILL_TO", "SHIP_TO"] },
      { name: "label", kind: "text", required: true },
      { name: "line1", kind: "text", required: true },
      { name: "line2", kind: "text" },
      { name: "city", kind: "text" },
      { name: "state_code", kind: "text" },
      { name: "pincode", kind: "text" },
      { name: "gstin", kind: "text" },
      { name: "is_default", kind: "bool" },
      { name: "is_active", kind: "bool" },
    ],
  },
  {
    path: "suppliers", table: "supplier", idColumn: "supplier_id", permission: "SUPPLIER", autoCode: "V", uniqueName: true,
    fields: [
      { name: "is_active", kind: "bool" },
      { name: "code", kind: "text", required: true },
      { name: "name", kind: "text", required: true },
      { name: "gstin", kind: "text" },
      { name: "pan", kind: "text" },
      { name: "state_code", kind: "text" },
      { name: "credit_days", kind: "int", min: 0 },
    ],
  },
  {
    path: "operations", table: "operation", idColumn: "operation_id", permission: "OPERATION", autoCode: "PRC-", autoPad: 3, uniqueName: true,
    fields: [
      { name: "is_active", kind: "bool" },
      { name: "code", kind: "text", required: true },
      { name: "name", kind: "text", required: true },
      { name: "inspection_required", kind: "bool" },
    ],
  },
  {
    path: "uoms", table: "uom", idColumn: "uom_id", permission: "UOM",
    fields: [
      { name: "is_active", kind: "bool" },
      { name: "code", kind: "text", required: true },
      { name: "decimals", kind: "int", min: 0, max: 6 },
      { name: "rounding_rule", kind: "enum", values: ["NONE", "UP", "NEAREST"] },
    ],
  },
  {
    path: "warehouses", table: "warehouse", idColumn: "warehouse_id", permission: "WAREHOUSE",
    fields: [
      { name: "is_active", kind: "bool" },
      { name: "code", kind: "text", required: true },
      { name: "name", kind: "text", required: true },
      { name: "kind", kind: "enum", required: true, values: ["RAW", "PRODUCTION", "WIP", "FINISHED", "REJECTED", "SCRAP", "VENDOR"] },
      { name: "plant_id", kind: "ref", table: "plant", pk: "plant_id", required: true },
    ],
  },
  {
    path: "items", table: "item", idColumn: "item_id", permission: "ITEM",
    fields: [
      { name: "is_active", kind: "bool" },
      { name: "code", kind: "text", required: true },
      { name: "description", kind: "text", required: true },
      { name: "category_id", kind: "ref", table: "item_category", pk: "category_id", required: true },
      { name: "base_uom_id", kind: "ref", table: "uom", pk: "uom_id", required: true },
      { name: "hsn_code", kind: "text" },
      { name: "tax_code", kind: "text" },
      { name: "material_type", kind: "text" },
      { name: "material_spec", kind: "text" },
      { name: "drawing_no", kind: "text" },
      { name: "customer_part_no", kind: "text" },
      { name: "alt_uom_id", kind: "ref", table: "uom", pk: "uom_id" },
      { name: "base_qty_per_alt", kind: "text" },
      { name: "inspection_required", kind: "bool" },
      { name: "batch_tracked", kind: "bool" },
      { name: "serial_tracked", kind: "bool" },
      { name: "standard_rate", kind: "text" },
    ],
  },
];

/** Approval types in the approval matrix (migration 024). */
const APPROVAL_TYPES = ["PURCHASE_ORDER", "BOM", "INVOICE", "INVOICE_RETURN", "VENDOR_ISSUE", "CREDIT_OVERRIDE", "STOCK_ADJUSTMENT", "STOCK_TRANSFER", "STOCK_COUNT", "MATERIAL_REQUEST", "PRODUCTION_ORDER"];

/** Reset codes: six digits, 15 minutes, five wrong attempts. The stored value is a hash bound to the request. */
const RESET_MAX_ATTEMPTS = 5;
function resetCodeHash(resetId: string, code: string): string {
  return createHash("sha256").update(`${resetId}:${code}`).digest("hex");
}
function escapeHtml(v: string): string {
  return v.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

/** Sign-in and password-reset calls are not business writes, so they do not need an Idempotency-Key. */
const AUTH_EXEMPT_FROM_KEY = new Set([
  "/api/v1/auth/login",
  "/api/v1/auth/logout",
  "/api/v1/auth/forgot-password",
  "/api/v1/auth/reset-password",
]);

interface Ctx {
  db: Pool;
  session: Session | null;
  body: unknown;
  idemKey: string | undefined;
}

interface Result {
  status: number;
  body: Json;
}

function send(res: ServerResponse, status: number, body: Json): void {
  if (status === 204 || body === null) {
    res.writeHead(status);
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "BAD_JSON", "request body is not valid JSON");
  }
}

function bearer(req: IncomingMessage): string | undefined {
  const h = req.headers.authorization;
  return h?.startsWith("Bearer ") ? h.slice(7) : undefined;
}

function requireSession(ctx: Ctx): Session {
  if (!ctx.session) throw new HttpError(401, "UNAUTHENTICATED", "sign in required");
  return ctx.session;
}

async function requirePermission(ctx: Ctx, permission: string, db: Pool | PoolClient = ctx.db): Promise<Session> {
  const s = requireSession(ctx);
  if (!(await can(db, s, permission))) {
    throw new HttpError(403, "FORBIDDEN", `permission ${permission} is required`);
  }
  return s;
}

/** Runs fn in a transaction with the acting user set, so audit rows carry who made the change. */
async function inTransaction<T>(db: Pool, userId: string, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query("BEGIN");
    await c.query(`SELECT set_config('app.user_id', $1, true)`, [userId]);
    const result = await fn(c);
    await c.query("COMMIT");
    return result;
  } catch (err) {
    await c.query("ROLLBACK");
    throw err;
  } finally {
    c.release();
  }
}

const ACTIVE_TABLES = new Set(["customer", "supplier", "uom", "warehouse", "item"]);

/** Validates a request body against a resource. Returns only the known, cleaned fields. */
async function validate(
  db: Pool | PoolClient,
  res: Resource,
  companyId: string,
  body: unknown,
  partial = false,
): Promise<Record<string, string | number | boolean>> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "VALIDATION", "request body must be a JSON object");
  }
  const input = body as Record<string, unknown>;
  const out: Record<string, string | number | boolean> = {};
  if (partial && res.autoCode && input.code !== undefined) {
    throw new HttpError(400, "VALIDATION", "the code is generated automatically and cannot be changed");
  }
  for (const f of res.fields) {
    const raw = input[f.name];
    const missing = raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "");
    if (missing) {
      if (partial) continue; // an amendment only sends the fields that change
      if (f.kind !== "bool" && f.required) throw new HttpError(400, "VALIDATION", `${f.name} is required`);
      continue;
    }
    switch (f.kind) {
      case "text":
        if (typeof raw !== "string") throw new HttpError(400, "VALIDATION", `${f.name} must be text`);
        out[f.name] = raw.trim();
        break;
      case "int":
        if (typeof raw !== "number" || !Number.isInteger(raw)) throw new HttpError(400, "VALIDATION", `${f.name} must be a whole number`);
        if ((f.min !== undefined && raw < f.min) || (f.max !== undefined && raw > f.max)) {
          throw new HttpError(400, "VALIDATION", `${f.name} is out of range`);
        }
        out[f.name] = raw;
        break;
      case "bool":
        if (typeof raw !== "boolean") throw new HttpError(400, "VALIDATION", `${f.name} must be true or false`);
        out[f.name] = raw;
        break;
      case "date":
        if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(Date.parse(raw))) {
          throw new HttpError(400, "VALIDATION", `${f.name} must be a date as YYYY-MM-DD`);
        }
        out[f.name] = raw;
        break;
      case "enum":
        if (typeof raw !== "string" || !f.values.includes(raw)) {
          throw new HttpError(400, "VALIDATION", `${f.name} must be one of ${f.values.join(", ")}`);
        }
        out[f.name] = raw;
        break;
      case "ref": {
        if (typeof raw !== "string") throw new HttpError(400, "VALIDATION", `${f.name} must be an id`);
        // The referenced row must exist AND belong to the same company. Foreign keys alone do not check this.
        const activeOnly = ACTIVE_TABLES.has(f.table) ? " AND is_active" : "";
        const found = await db.query(
          `SELECT 1 FROM ${f.table} WHERE ${f.pk} = $1 AND company_id = $2${activeOnly}`,
          [raw, companyId],
        );
        if (found.rowCount === 0) throw new HttpError(400, "REFERENCE", `${f.name} does not exist in this company`);
        out[f.name] = raw;
        break;
      }
    }
  }
  return out;
}

function requestHash(path: string, body: unknown): string {
  return createHash("sha256").update(path + "\n" + JSON.stringify(body ?? null)).digest("hex");
}

/** Rule refusals raised by the database. Each message starts with its code. */
// ---- BOMs ------------------------------------------------------------------------------------------

const QTY_TEXT = /^\d{1,12}(\.\d{1,3})?$/;

interface ComponentRow {
  line_no: number;
  component_item_id: string;
  qty_per_unit: string;
  uom_id: string;
  scrap_pct: number;
  process_loss_pct: number;
  reserve_at_release: boolean;
  operation_id: string | null;
  is_subcontract: boolean;
  rmc_rate: string;
  freight_amount: string;
}

const MONEY_TEXT = /^\d{1,10}(\.\d{1,3})?$/;
const PCT_TEXT = /^\d{1,3}(\.\d{1,4})?$/;
const COSTING_KEYS = ["inventory", "wastage", "overhead", "transport", "profit"] as const;
const COSTING_COLS = COSTING_KEYS.flatMap((k) => [`${k}_pct`, `${k}_mode`]);
type Costing = Record<string, string>;

/** Reads the five costing items of a BOM version: a percentage, or a fixed amount (mode AMT). Missing ones take the sheet defaults. */
function cleanCosting(raw: unknown): Costing {
  const src = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const defaults: Record<string, string> = { inventory: "1.25", wastage: "1", overhead: "1", transport: "1", profit: "3" };
  const out: Costing = {};
  for (const k of COSTING_KEYS) {
    const mode = src[`${k}_mode`] === undefined || src[`${k}_mode`] === null || src[`${k}_mode`] === "" ? "PCT" : src[`${k}_mode`];
    if (mode !== "PCT" && mode !== "AMT") throw new HttpError(400, "VALIDATION", `${k}_mode must be PCT or AMT`);
    const v = src[`${k}_pct`];
    let value = defaults[k];
    if (v !== undefined && v !== null && v !== "") {
      value = typeof v === "number" ? String(v) : typeof v === "string" ? v : "";
      if (mode === "PCT") {
        if (!PCT_TEXT.test(value) || Number(value) >= 100) throw new HttpError(400, "VALIDATION", `${k} percentage must be from 0 to under 100, with up to 4 decimals`);
      } else if (!MONEY_TEXT.test(value)) {
        throw new HttpError(400, "VALIDATION", `${k} amount must be an amount with up to 3 decimals`);
      }
    }
    out[`${k}_pct`] = value;
    out[`${k}_mode`] = mode as string;
  }
  return out;
}

/** Placeholders and values for the costing columns of a BOM version, in COSTING_COLS order. */
function costingInsert(costing: Costing, from: number): { cols: string; marks: string; vals: string[] } {
  const vals = COSTING_COLS.map((c) => costing[c]);
  return { cols: COSTING_COLS.join(", "), marks: COSTING_COLS.map((_, i) => `$${from + i}`).join(", "), vals };
}

/** Checks the component lines of a BOM version. Every item and unit must exist, be active and belong to the company. */
async function cleanComponents(c: PoolClient, company: string, parent: string, raw: unknown): Promise<ComponentRow[]> {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new HttpError(400, "VALIDATION", "components must be a non-empty list");
  }
  const out: ComponentRow[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const row = raw[i] as Record<string, unknown>;
    const where = `components[${i}]`;
    if (typeof row !== "object" || row === null) throw new HttpError(400, "VALIDATION", `${where} must be an object`);
    const item = requireUuid(row.component_item_id, `${where}.component_item_id`);
    const uom = requireUuid(row.uom_id, `${where}.uom_id`);
    if (item === parent) throw new HttpError(400, "BOM_SELF_REFERENCE", "a BOM cannot use its own parent item as a component");
    if (seen.has(item)) throw new HttpError(400, "VALIDATION", `${where}: the same component appears twice`);
    seen.add(item);
    const qty = String(row.qty_per_unit ?? "");
    if (!QTY_TEXT.test(qty) || Number(qty) <= 0) {
      throw new HttpError(400, "VALIDATION", `${where}.qty_per_unit must be a positive number with up to 3 decimals`);
    }
    const pct = (v: unknown, name: string): number => {
      if (v === undefined) return 0;
      if (typeof v !== "number" || v < 0 || v >= 100) throw new HttpError(400, "VALIDATION", `${where}.${name} must be from 0 to under 100`);
      return v;
    };
    if (row.reserve_at_release !== undefined && typeof row.reserve_at_release !== "boolean") {
      throw new HttpError(400, "VALIDATION", `${where}.reserve_at_release must be true or false`);
    }
    if (row.is_subcontract !== undefined && typeof row.is_subcontract !== "boolean") {
      throw new HttpError(400, "VALIDATION", `${where}.is_subcontract must be true or false`);
    }
    let operation: string | null = null;
    if (row.operation_id !== undefined && row.operation_id !== null && row.operation_id !== "") {
      operation = requireUuid(row.operation_id, `${where}.operation_id`);
      const opOk = (await c.query(`SELECT 1 FROM operation WHERE operation_id = $1 AND company_id = $2 AND is_active`, [operation, company])).rowCount;
      if (!opOk) throw new HttpError(400, "REFERENCE", `${where}.operation_id does not exist, or is deactivated, in this company`);
    }
    const itemOk = (await c.query(`SELECT 1 FROM item WHERE item_id = $1 AND company_id = $2 AND is_active`, [item, company])).rowCount;
    const uomOk = (await c.query(`SELECT 1 FROM uom WHERE uom_id = $1 AND company_id = $2 AND is_active`, [uom, company])).rowCount;
    if (!itemOk) throw new HttpError(400, "REFERENCE", `${where}.component_item_id does not exist, or is deactivated, in this company`);
    if (!uomOk) throw new HttpError(400, "REFERENCE", `${where}.uom_id does not exist, or is deactivated, in this company`);
    const money = (v: unknown, name: string): string => {
      if (v === undefined || v === null || v === "") return "0";
      const t = typeof v === "number" ? String(v) : typeof v === "string" ? v : "";
      if (!MONEY_TEXT.test(t)) throw new HttpError(400, "VALIDATION", `${where}.${name} must be an amount with up to 3 decimals`);
      return t;
    };
    out.push({
      rmc_rate: money(row.rmc_rate, "rmc_rate"),
      freight_amount: money(row.freight_amount, "freight_amount"),
      line_no: i + 1,
      component_item_id: item,
      qty_per_unit: qty,
      uom_id: uom,
      scrap_pct: pct(row.scrap_pct, "scrap_pct"),
      process_loss_pct: pct(row.process_loss_pct, "process_loss_pct"),
      reserve_at_release: row.reserve_at_release === undefined ? true : (row.reserve_at_release as boolean),
      operation_id: operation,
      is_subcontract: row.is_subcontract === true,
    });
  }
  // Point 6: a process is either in-house or a job order within one BOM; its lines must agree.
  const flagByOp = new Map<string, boolean>();
  for (const r of out) {
    if (r.is_subcontract && !r.operation_id) throw new HttpError(400, "VALIDATION", "a job-order line needs a process");
    if (!r.operation_id) continue;
    const prev = flagByOp.get(r.operation_id);
    if (prev !== undefined && prev !== r.is_subcontract) {
      throw new HttpError(400, "VALIDATION", "a process must be either in-house or a job order on every line of this BOM");
    }
    flagByOp.set(r.operation_id, r.is_subcontract);
  }
  return out;
}

async function insertComponents(c: PoolClient, version: string, rows: ComponentRow[]): Promise<void> {
  for (const r of rows) {
    await c.query(
      `INSERT INTO bom_component (bom_version_id, line_no, component_item_id, qty_per_unit, uom_id, scrap_pct, process_loss_pct, reserve_at_release, operation_id, is_subcontract, rmc_rate, freight_amount)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [version, r.line_no, r.component_item_id, r.qty_per_unit, r.uom_id, r.scrap_pct, r.process_loss_pct, r.reserve_at_release, r.operation_id, r.is_subcontract, r.rmc_rate, r.freight_amount],
    );
  }
}

interface ProcessRow { seq_no: number; operation_id: string; is_subcontract: boolean; charge_per_unit: string }

/** Checks the process steps of a BOM version (a step may have no material lines). Null means the body did not send processes. */
async function cleanProcesses(c: PoolClient, company: string, raw: unknown): Promise<ProcessRow[] | null> {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) throw new HttpError(400, "VALIDATION", "processes must be a list");
  const out: ProcessRow[] = [];
  const seen = new Set<string>();
  for (const [i, item] of raw.entries()) {
    const where = `processes[${i + 1}]`;
    const row = bodyObject(item);
    const op = requireUuid(row.operation_id, `${where}.operation_id`);
    if (seen.has(op)) throw new HttpError(400, "VALIDATION", `${where}: the same process appears twice`);
    seen.add(op);
    const opOk = (await c.query(`SELECT 1 FROM operation WHERE operation_id = $1 AND company_id = $2 AND is_active`, [op, company])).rowCount;
    if (!opOk) throw new HttpError(400, "REFERENCE", `${where}.operation_id does not exist, or is deactivated, in this company`);
    if (row.is_subcontract !== undefined && typeof row.is_subcontract !== "boolean") {
      throw new HttpError(400, "VALIDATION", `${where}.is_subcontract must be true or false`);
    }
    const charge = row.charge_per_unit === undefined || row.charge_per_unit === null ? "0" : String(row.charge_per_unit);
    if (!/^\d{1,10}(\.\d{1,4})?$/.test(charge)) {
      throw new HttpError(400, "VALIDATION", `${where}.charge_per_unit must be zero or more, with up to 4 decimals`);
    }
    out.push({ seq_no: i + 1, operation_id: op, is_subcontract: row.is_subcontract === true, charge_per_unit: charge });
  }
  return out;
}

/** Replaces the process steps of a version. Null leaves them as they are. */
async function insertProcesses(c: PoolClient, version: string, rows: ProcessRow[] | null): Promise<void> {
  if (rows === null) return;
  await c.query(`DELETE FROM bom_process WHERE bom_version_id = $1`, [version]);
  for (const r of rows) {
    await c.query(
      `INSERT INTO bom_process (bom_version_id, seq_no, operation_id, is_subcontract, charge_per_unit) VALUES ($1,$2,$3,$4,$5)`,
      [version, r.seq_no, r.operation_id, r.is_subcontract, r.charge_per_unit],
    );
  }
}

/** Reads a BOM version with its components, after any change. */
async function readVersion(c: PoolClient | Pool, company: string, version: string): Promise<Record<string, unknown> | null> {
  const head = (await c.query(
    `SELECT bv.bom_version_id, bv.bom_id, bv.revision, bv.status, bv.approved_by, bv.approved_at, bh.parent_item_id,
            bv.inventory_pct::text AS inventory_pct, bv.inventory_mode, bv.wastage_pct::text AS wastage_pct, bv.wastage_mode,
            bv.overhead_pct::text AS overhead_pct, bv.overhead_mode, bv.transport_pct::text AS transport_pct, bv.transport_mode,
            bv.profit_pct::text AS profit_pct, bv.profit_mode
       FROM bom_version bv JOIN bom_header bh USING (bom_id)
      WHERE bv.bom_version_id = $1 AND bh.company_id = $2`,
    [version, company],
  )).rows[0];
  if (!head) return null;
  const components = (await c.query(
    `SELECT line_no, component_item_id, qty_per_unit::text AS qty_per_unit, uom_id, operation_id,
            scrap_pct::text AS scrap_pct, process_loss_pct::text AS process_loss_pct, reserve_at_release, is_subcontract,
            rmc_rate::text AS rmc_rate, freight_amount::text AS freight_amount
       FROM bom_component WHERE bom_version_id = $1 ORDER BY line_no`,
    [version],
  )).rows;
  const processes = (await c.query(
    `SELECT bp.seq_no, bp.operation_id, o.code, o.name, bp.is_subcontract, bp.charge_per_unit::text AS charge_per_unit
       FROM bom_process bp JOIN operation o ON o.operation_id = bp.operation_id
      WHERE bp.bom_version_id = $1 ORDER BY bp.seq_no`,
    [version],
  )).rows;
  return { ...head, components, processes };
}

// Checks and prices the counted lines of a stock count. Used by create and by editing a draft, so both follow the same rules.
async function countLinesFor(c: PoolClient, companyId: string, warehouse: string, rawLines: unknown): Promise<{ item: string; counted: string; system: string; cost: string | null }[]> {
        const lines: { item: string; counted: string; system: string; cost: string | null }[] = [];
        for (const [i, raw] of (rawLines as unknown[]).entries()) {
          const where = `line ${i + 1}`;
          const l = bodyObject(raw);
          const item = requireUuid(l.item_id, `${where} item_id`);
          const counted = (typeof l.counted_qty === "number" ? String(l.counted_qty) : typeof l.counted_qty === "string" ? l.counted_qty : "");
          if (!/^\d+(\.\d{1,3})?$/.test(counted)) throw new HttpError(400, "VALIDATION", `${where} counted_qty must be a quantity of zero or more, with up to 3 decimals`);
          const itemOk = (await c.query(`SELECT 1 FROM item WHERE item_id=$1 AND company_id=$2 AND is_active`, [item, companyId])).rowCount;
          if (!itemOk) throw new HttpError(400, "REFERENCE", `${where} item does not exist, or is deactivated, in this company`);
          const system = (await c.query(`SELECT coalesce(on_hand_qty,0)::text AS q FROM stock_balance WHERE warehouse_id=$1 AND item_id=$2`, [warehouse, item])).rows[0]?.q ?? "0";
          let cost: string | null = null;
          if (l.unit_cost !== undefined && l.unit_cost !== null && l.unit_cost !== "") {
            const uc = String(l.unit_cost);
            if (!/^\d+(\.\d{1,4})?$/.test(uc)) throw new HttpError(400, "VALIDATION", `${where} unit_cost must be an amount of zero or more`);
            cost = uc;
          }
          if (Number(counted) > Number(system) && cost === null) {
            throw new HttpError(400, "VALIDATION", `${where} is above the books (${system}), so it needs a unit_cost`);
          }
          lines.push({ item, counted, system, cost });
        }
        return lines;
}

const RULE_CODES = ["R2_STOCK_SHORT", "ITEM_NOT_IN_BOM", "JOB_NOT_IN_PROGRESS", "PROCESS_NOT_RUNNING", "JOB_NOT_OPEN", "RETURN_EXCEEDS_ISSUED", "JOB_NOT_RELEASED", "NOT_RUNNING", "NOT_PAUSED", "ENTRY_NOT_SUPPORTED", "JOB_NOT_DRAFT", "NO_MATERIALS", "MATERIAL_SHORT_AT_SHOP", "OVER_PRODUCED", "OUTPUT_NOT_SUPPORTED", "BOM_NOT_FOUND", "BOM_NOT_DRAFT", "SAME_USER_APPROVAL", "NUMBER_RESET", "COSTING_LOCKED", "APPROVAL_NOT_GRANTED", "APPROVAL_GRANT_DELETE", "APPROVAL_GRANT_FIXED", "CREDIT_LIMIT_EXCEEDED", "SALES_ORDER_NOT_FOUND", "SALES_ORDER_NOT_DRAFT", "REVERSAL_ISSUED", "REVERSAL_NEEDS_FIFO", "REVERSAL_NO_LAYER", "ROUTED_JOB", "ROUTING_INCOMPLETE", "OPERATION_NOT_RUNNING", "OPERATION_NOT_READY", "PREVIOUS_OPERATION_NOT_DONE", "OPERATION_ALREADY_RUNNING", "NOT_ON_ROUTING", "QTY_PENDING", "OPERATION_INCOMPLETE", "LAST_OPERATION", "NOT_LAST_OPERATION", "OVER_JOB_QTY", "AHEAD_OF_PREVIOUS", "ACTION_NOT_SUPPORTED", "OVER_IN_QTY", "REASON_REQUIRED", "INSPECTION_REQUIRED", "ROUTED_OUTPUT", "OVER_PLANNED", "NOT_SUBCONTRACT", "SUBCONTRACT_MATERIAL", "SUBCONTRACT_OUTPUT", "SUBCONTRACT_REJECT", "SUBCONTRACT_LAST", "MATERIAL_AT_VENDOR", "VENDOR_SHORT", "ADJUSTMENT_NOT_FOUND", "ADJUSTMENT_NOT_DRAFT", "WAREHOUSE_PLANT", "TRANSFER_NOT_FOUND", "TRANSFER_NOT_DRAFT", "TRANSFER_NOT_APPROVED", "TRANSFER_NOT_IN_TRANSIT", "COUNT_NOT_FOUND", "COUNT_NOT_DRAFT", "COUNT_COST_REQUIRED", "EXCEPTION_NOT_FOUND", "EXCEPTION_NOT_REQUESTED", "NEGATIVE_NO_COST", "NEGATIVE_NOT_ALLOWED"];
const RULE_MESSAGES: Record<string, string> = {
  REVERSAL_ISSUED: "some of the goods from this receipt have already been issued, so it cannot be reversed; return those goods to the supplier instead",
  REVERSAL_NEEDS_FIFO: "receipts can only be reversed when stock is valued by FIFO",
  REVERSAL_NO_LAYER: "the stock layer for this receipt was not found",
  CREDIT_LIMIT_EXCEEDED: "this order would take the customer over the credit limit; an approver with the credit override grant can override it",
  SALES_ORDER_NOT_FOUND: "no sales order with that number in this company",
  SALES_ORDER_NOT_DRAFT: "only a draft sales order can be approved",
  APPROVAL_NOT_GRANTED: "this user is not in the approval matrix for this approval type",
  APPROVAL_GRANT_DELETE: "approval grants are revoked, not deleted",
  APPROVAL_GRANT_FIXED: "only revoking an approval grant can change it",
  NUMBER_RESET: "a document number that has been used cannot be made available again; the next number can only move forward",
  COSTING_LOCKED: "the costing method cannot change after stock has moved",
  R2_STOCK_SHORT: "not enough stock available for this quantity",
  JOB_NOT_OPEN: "returns are allowed only while the job is in progress or completed",
  JOB_NOT_RELEASED: "the job must be released before it can start",
  NOT_RUNNING: "the job is not running, so there is nothing to pause",
  NOT_PAUSED: "the job is not paused",
  ENTRY_NOT_SUPPORTED: "this entry type is not supported",
  JOB_NOT_DRAFT: "only a draft job can be released",
  NO_MATERIALS: "the job has no material lines to issue",
  MATERIAL_SHORT_AT_SHOP: "the shop floor does not hold enough of a material for this output; issue more first",
  OVER_PRODUCED: "this quantity is more than is pending on the job",
  OUTPUT_NOT_SUPPORTED: "this output type is not supported",
  RETURN_EXCEEDS_ISSUED: "this quantity is more than is outstanding on the job for this item",
  ITEM_NOT_IN_BOM: "this item is not a material of the job card",
  JOB_NOT_IN_PROGRESS: "the job card is not in progress",
  PROCESS_NOT_RUNNING: "the process is not running (it has not started, or it is paused)",
};

function mapDbError(err: unknown): HttpError | null {
  const code = (err as { code?: string }).code;
  const message = String((err as Error).message ?? "");
  // Match the code as a whole word followed by a colon, so NOT_RUNNING does not match PROCESS_NOT_RUNNING.
  const rule = RULE_CODES.find((r) => new RegExp(`(^|[^A-Z_])${r}:`).test(message));
  if (rule) {
    return new HttpError(400, rule, RULE_MESSAGES[rule] ?? message);
  }
  if (code === "23505") return new HttpError(409, "DUPLICATE", "a record with this code already exists");
  if (code === "23514") return new HttpError(400, "BUSINESS_RULE", "the value breaks a business rule");
  if (code === "23503") return new HttpError(400, "REFERENCE", "a referenced record does not exist");
  return null;
}

/** Dates go out as plain YYYY-MM-DD text, so screens and tests see the same value the user typed. */
function columnList(res: Resource): string {
  return [res.idColumn, ...res.fields.map((f) => (f.kind === "date" ? `to_char(${f.name}, 'YYYY-MM-DD') AS ${f.name}` : f.name))].join(", ");
}

/** Active items whose category class is in `classes`. Readable with ITEM.VIEW, SALES_ORDER.VIEW or BOM.VIEW. */
async function listItemsByClass(ctx: Ctx, classes: string[]): Promise<Result> {
  const s = requireSession(ctx);
  const allowed = (await can(ctx.db, s, "ITEM.VIEW")) || (await can(ctx.db, s, "SALES_ORDER.VIEW")) || (await can(ctx.db, s, "BOM.VIEW"));
  if (!allowed) throw new HttpError(403, "FORBIDDEN", "permission ITEM.VIEW is required");
  const rows = (await ctx.db.query(
    `SELECT i.item_id, i.code, i.description, i.base_uom_id
       FROM item i JOIN item_category c ON c.category_id = i.category_id
      WHERE i.company_id = $1 AND c.item_class = ANY($2::text[]) AND i.is_active
      ORDER BY i.code`, [s.companyId, classes])).rows;
  return { status: 200, body: rows };
}

async function listRecords(ctx: Ctx, res: Resource): Promise<Result> {
  // Processes are shared reference data: every signed-in user of the company can see them. Creating or
  // changing a process still needs its own right (OPERATION.CREATE / OPERATION.EDIT).
  const s = res.table === "operation" ? requireSession(ctx) : await requirePermission(ctx, `${res.permission}.VIEW`);
  const cols = columnList(res);
  const rows = (await ctx.db.query(
    `SELECT ${cols} FROM ${res.table} WHERE company_id = $1 ORDER BY ${res.fields[0].name}`,
    [s.companyId],
  )).rows;
  return { status: 200, body: rows };
}

/** Runs a write in one transaction with the Idempotency-Key rules (R4 at the API level). */
async function idempotentWrite(ctx: Ctx, s: Session, path: string, run: (c: PoolClient) => Promise<Result>): Promise<Result> {
  const hash = requestHash(path, ctx.body);
  try {
    return await inTransaction(ctx.db, s.userId, async (c) => {
      if (ctx.idemKey) {
        // Claim the key inside this transaction. A concurrent or repeated request waits here,
        // then receives the stored answer instead of creating a second record.
        const claimed = await c.query(
          `INSERT INTO api_idempotency (company_id, user_id, idem_key, request_hash)
           VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING 1`,
          [s.companyId, s.userId, ctx.idemKey, hash],
        );
        if (claimed.rowCount === 0) {
          const prev = (await c.query(
            `SELECT request_hash, status_code, response FROM api_idempotency
              WHERE company_id=$1 AND user_id=$2 AND idem_key=$3`,
            [s.companyId, s.userId, ctx.idemKey],
          )).rows[0];
          if (prev.request_hash !== hash) {
            throw new HttpError(422, "IDEMPOTENCY_MISMATCH", "this Idempotency-Key was used with a different request");
          }
          if (prev.response === null) {
            throw new HttpError(409, "IDEMPOTENCY_IN_PROGRESS", "the first request with this key has not finished");
          }
          return { status: prev.status_code as number, body: prev.response as Json };
        }
      }

      const result = await run(c);

      if (ctx.idemKey) {
        await c.query(
          `UPDATE api_idempotency SET status_code=$4, response=$5
            WHERE company_id=$1 AND user_id=$2 AND idem_key=$3`,
          [s.companyId, s.userId, ctx.idemKey, result.status, JSON.stringify(result.body)],
        );
      }
      return result;
    });
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const mapped = mapDbError(err);
    if (mapped) throw mapped;
    throw err;
  }
}

/** Refuses a name already used by another record of the same master in this company. */
async function requireUniqueName(c: PoolClient, res: Resource, companyId: string, name: string, exceptId: string | null): Promise<void> {
  const hit = (await c.query(
    `SELECT code FROM ${res.table}
      WHERE company_id = $1 AND lower(regexp_replace(btrim(name), '\\s+', ' ', 'g')) = lower(regexp_replace(btrim($2), '\\s+', ' ', 'g')) AND ($3::uuid IS NULL OR ${res.idColumn} <> $3::uuid)
      LIMIT 1`,
    [companyId, name, exceptId],
  )).rows[0];
  if (hit) {
    throw new HttpError(409, "DUPLICATE", `a ${res.path.replace(/s$/, "")} named "${name.trim()}" already exists (code ${hit.code})`);
  }
}

// Point 4: a finished-goods item must carry a drawing number. Checked on create and on any change to the item.
/** The standard rate of a service item (freight, packing) is a plain amount: up to 2 decimals, not negative. */
function requireStandardRate(values: Record<string, unknown>): void {
  if (values.standard_rate === undefined || values.standard_rate === null || values.standard_rate === "") return;
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(String(values.standard_rate))) {
    throw new HttpError(400, "VALIDATION", "standard rate must be an amount with up to 2 decimals");
  }
}

async function requireFinishedDrawing(db: Pool | PoolClient, companyId: string, categoryId: string | null, drawingNo: string | null): Promise<void> {
  if (!categoryId) return;
  const cls = (await db.query(`SELECT item_class FROM item_category WHERE category_id = $1 AND company_id = $2`, [categoryId, companyId])).rows[0];
  if (cls?.item_class === "FINISHED" && !(drawingNo && drawingNo.trim())) {
    throw new HttpError(400, "VALIDATION", "a finished-goods item needs a drawing number");
  }
}

async function updateRecord(ctx: Ctx, res: Resource, path: string, id: string): Promise<Result> {
  const s = await requirePermission(ctx, `${res.permission}.EDIT`);
  return idempotentWrite(ctx, s, path, async (c) => {
    const values = await validate(c, res, s.companyId, ctx.body, true);
    if (res.path === "items") {
      requireStandardRate(values);
      const cur = (await c.query(`SELECT category_id, drawing_no FROM item WHERE item_id = $1 AND company_id = $2`, [id, s.companyId])).rows[0];
      if (cur) {
        const cat = typeof values.category_id === "string" ? values.category_id : (cur.category_id as string | null);
        const dwg = values.drawing_no !== undefined ? String(values.drawing_no) : (cur.drawing_no as string | null);
        await requireFinishedDrawing(c, s.companyId, cat, dwg);
      }
    }
    const names = Object.keys(values);
    if (names.length === 0) throw new HttpError(400, "VALIDATION", "no fields to change");
    if (res.uniqueName && typeof values.name === "string") {
      await requireUniqueName(c, res, s.companyId, values.name, id);
    }
    const sets = names.map((n, i) => `${n} = $${i + 1}`).join(", ");
    const updated = (await c.query(
      `UPDATE ${res.table} SET ${sets}
       WHERE company_id = $${names.length + 1} AND ${res.idColumn} = $${names.length + 2}
       RETURNING ${columnList({ ...res, fields: res.fields.filter((f) => names.includes(f.name)) })}`,
      [...Object.values(values), s.companyId, id],
    )).rows[0];
    if (!updated) throw new HttpError(404, "NOT_FOUND", "record not found in this company");
    return { status: 200, body: updated };
  });
}

/** Next automatic code for a master: prefix plus a counter (four digits unless autoPad says otherwise), skipping any code already in use. */
async function nextAutoCode(c: PoolClient, companyId: string, res: Resource): Promise<string> {
  const prefix = res.autoCode ?? "";
  for (;;) {
    const n = (await c.query(
      `INSERT INTO master_code_counter (company_id, table_name, next_value) VALUES ($1, $2, 2)
       ON CONFLICT (company_id, table_name) DO UPDATE SET next_value = master_code_counter.next_value + 1
       RETURNING next_value - 1 AS n`,
      [companyId, res.table],
    )).rows[0].n as number;
    const code = `${prefix}${String(n).padStart(res.autoPad ?? 4, "0")}`;
    const taken = (await c.query(`SELECT 1 FROM ${res.table} WHERE company_id = $1 AND code = $2`, [companyId, code])).rowCount;
    if (!taken) return code;
  }
}

async function createRecord(ctx: Ctx, res: Resource, path: string): Promise<Result> {
  const s = await requirePermission(ctx, `${res.permission}.CREATE`);
  return idempotentWrite(ctx, s, path, async (c) => {
    let body = ctx.body;
    if (res.autoCode) {
      const input = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
      if (typeof input.code === "string" && input.code.trim() !== "") {
        throw new HttpError(400, "VALIDATION", "the code is generated automatically and cannot be typed");
      }
      body = { ...input, code: await nextAutoCode(c, s.companyId, res) };
    }
    const values = await validate(c, res, s.companyId, body);
    if (res.path === "items") {
      requireStandardRate(values);
      await requireFinishedDrawing(c, s.companyId, typeof values.category_id === "string" ? values.category_id : null,
        typeof values.drawing_no === "string" ? values.drawing_no : null);
    }
    if (res.uniqueName && typeof values.name === "string") {
      await requireUniqueName(c, res, s.companyId, values.name, null);
    }
    const names = ["company_id", ...Object.keys(values)];
    const params = [s.companyId, ...Object.values(values)];
    const placeholders = names.map((_, i) => `$${i + 1}`).join(", ");
    const created = (await c.query(
      `INSERT INTO ${res.table} (${names.join(", ")}) VALUES (${placeholders})
       RETURNING ${columnList({ ...res, fields: res.fields.filter((f) => f.name in values) })}`,
      params,
    )).rows[0];
    if (res.table === "plant" && (await warehousesOff(c, s.companyId))) await ensureDefaultWarehouses(c, s.companyId);
    return { status: 201, body: created };
  });
}

const routes: { method: string; pattern: RegExp; handler: (ctx: Ctx, path: string) => Promise<Result> }[] = [
  // BOM create, revise and amend. Changes are made on a DRAFT version; an approved version is frozen.
  {
    method: "POST",
    pattern: /^\/api\/v1\/boms$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "BOM.CREATE");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = (ctx.body ?? {}) as Record<string, unknown>;
        const parent = requireUuid(b.parent_item_id, "parent_item_id");
        const parentOk = (await c.query(`SELECT 1 FROM item WHERE item_id = $1 AND company_id = $2 AND is_active`, [parent, s.companyId])).rowCount;
        if (!parentOk) throw new HttpError(400, "REFERENCE", "parent_item_id does not exist, or is deactivated, in this company");
        // A bill of materials is always for a finished good (client point 4).
        const parentClass = (await c.query(
          `SELECT c.item_class FROM item i JOIN item_category c ON c.category_id = i.category_id WHERE i.item_id = $1`, [parent])).rows[0]?.item_class;
        if (parentClass !== "FINISHED") throw new HttpError(400, "BUSINESS_RULE", "a bill of materials must be for a finished-goods item");
        const comps = await cleanComponents(c, s.companyId, parent, b.components);
        const procs = await cleanProcesses(c, s.companyId, b.processes);
        // One bill of materials per finished item: changes go in as a new revision of that BOM.
        const existingBom = (await c.query(`SELECT bom_id FROM bom_header WHERE company_id = $1 AND parent_item_id = $2`, [s.companyId, parent])).rows[0];
        if (existingBom) throw new HttpError(409, "DUPLICATE", "this item already has a bill of materials. Open it from the list and add a new revision instead");
        const costing = cleanCosting((b as Record<string, unknown>).costing);
        const bom = (await c.query(`INSERT INTO bom_header (company_id, parent_item_id) VALUES ($1, $2) RETURNING bom_id`, [s.companyId, parent])).rows[0].bom_id as string;
        const ci = costingInsert(costing, 3);
        const ver = (await c.query(
          `INSERT INTO bom_version (bom_id, revision, created_by, ${ci.cols}) VALUES ($1, 1, $2, ${ci.marks}) RETURNING bom_version_id`,
          [bom, s.userId, ...ci.vals],
        )).rows[0].bom_version_id as string;
        await insertComponents(c, ver, comps);
        await insertProcesses(c, ver, procs);
        return { status: 201, body: await readVersion(c, s.companyId, ver) };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/boms\/[0-9a-fA-F-]{36}\/revisions$/,
    handler: async (ctx, path) => {
      const bom = path.split("/")[4];
      const s = await requirePermission(ctx, "BOM.EDIT");
      return idempotentWrite(ctx, s, path, async (c) => {
        const hdr = (await c.query(`SELECT parent_item_id FROM bom_header WHERE bom_id = $1 AND company_id = $2`, [bom, s.companyId])).rows[0];
        if (!hdr) throw new HttpError(404, "NOT_FOUND", "BOM not found in this company");
        const open = (await c.query(`SELECT 1 FROM bom_version WHERE bom_id = $1 AND status = 'DRAFT'`, [bom])).rowCount;
        if (open) throw new HttpError(400, "BOM_DRAFT_OPEN", "a draft revision is already open; amend that draft instead");
        const comps = await cleanComponents(c, s.companyId, hdr.parent_item_id as string, (ctx.body ?? {} as Record<string, unknown>).components);
        const procs = await cleanProcesses(c, s.companyId, ((ctx.body ?? {}) as Record<string, unknown>).processes);
        const rev = (await c.query(`SELECT coalesce(max(revision), 0) + 1 AS r FROM bom_version WHERE bom_id = $1`, [bom])).rows[0].r as number;
        const costing = cleanCosting(((ctx.body ?? {}) as Record<string, unknown>).costing);
        const ci = costingInsert(costing, 4);
        const ver = (await c.query(
          `INSERT INTO bom_version (bom_id, revision, created_by, ${ci.cols}) VALUES ($1, $2, $3, ${ci.marks}) RETURNING bom_version_id`,
          [bom, rev, s.userId, ...ci.vals],
        )).rows[0].bom_version_id as string;
        await insertComponents(c, ver, comps);
        await insertProcesses(c, ver, procs);
        return { status: 201, body: await readVersion(c, s.companyId, ver) };
      });
    },
  },
  {
    method: "PATCH",
    pattern: /^\/api\/v1\/bom-versions\/[0-9a-fA-F-]{36}\/components$/,
    handler: async (ctx, path) => {
      const ver = path.split("/")[4];
      const s = await requirePermission(ctx, "BOM.EDIT");
      return idempotentWrite(ctx, s, path, async (c) => {
        const v = (await c.query(
          `SELECT bv.status, bh.parent_item_id FROM bom_version bv JOIN bom_header bh USING (bom_id)
            WHERE bv.bom_version_id = $1 AND bh.company_id = $2`, [ver, s.companyId],
        )).rows[0];
        if (!v) throw new HttpError(404, "NOT_FOUND", "BOM version not found in this company");
        if (v.status !== "DRAFT") throw new HttpError(400, "BOM_NOT_DRAFT", "only a draft can be amended; open a new revision instead");
        const comps = await cleanComponents(c, s.companyId, v.parent_item_id as string, (ctx.body ?? {} as Record<string, unknown>).components);
        const procs = await cleanProcesses(c, s.companyId, ((ctx.body ?? {}) as Record<string, unknown>).processes);
        const costing = cleanCosting(((ctx.body ?? {}) as Record<string, unknown>).costing);
        const ci = costingInsert(costing, 2);
        await c.query(`UPDATE bom_version SET ${COSTING_COLS.map((col, i) => `${col}=${ci.marks.split(", ")[i]}`).join(", ")} WHERE bom_version_id = $1`, [ver, ...ci.vals]);
        await c.query(`DELETE FROM bom_component WHERE bom_version_id = $1`, [ver]);
        await insertComponents(c, ver, comps);
        await insertProcesses(c, ver, procs);
        return { status: 200, body: await readVersion(c, s.companyId, ver) };
      });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/bom-versions\/[0-9a-fA-F-]{36}$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "BOM.VIEW");
      const row = await readVersion(ctx.db, s.companyId, path.split("/")[4]);
      if (!row) throw new HttpError(404, "NOT_FOUND", "BOM version not found in this company");
      return { status: 200, body: row };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/boms\/[0-9a-fA-F-]{36}\/versions$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "BOM.VIEW");
      const rows = (await ctx.db.query(
        `SELECT v.bom_version_id, v.revision, v.status, v.approved_at
           FROM bom_version v JOIN bom_header bh USING (bom_id)
          WHERE v.bom_id = $1 AND bh.company_id = $2
          ORDER BY v.revision DESC`,
        [path.split("/")[4], s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/boms$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "BOM.VIEW");
      const rows = (await ctx.db.query(
        `SELECT bh.bom_id, bh.parent_item_id, i.code AS parent_code,
                (SELECT max(revision) FROM bom_version v WHERE v.bom_id = bh.bom_id) AS latest_revision,
                (SELECT max(revision) FROM bom_version v WHERE v.bom_id = bh.bom_id AND v.status = 'APPROVED') AS approved_revision
           FROM bom_header bh JOIN item i ON i.item_id = bh.parent_item_id
          WHERE bh.company_id = $1 ORDER BY i.code`,
        [s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  // Company settings. The company itself is never created or deleted here.
  {
    method: "GET",
    pattern: /^\/api\/v1\/company$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "COMPANY.VIEW");
      const row = (await ctx.db.query(`SELECT ${columnList(companyResource)} FROM company WHERE company_id = $1`, [s.companyId])).rows[0];
      return { status: 200, body: row };
    },
  },
  {
    method: "PATCH",
    pattern: /^\/api\/v1\/company$/,
    handler: async (ctx, path) => {
      const s = requireSession(ctx);
      const result = await updateRecord(ctx, companyResource, path, s.companyId);
      const client = await ctx.db.connect();
      try {
        if (await warehousesOff(client, s.companyId)) await ensureDefaultWarehouses(client, s.companyId);
      } finally {
        client.release();
      }
      return result;
    },
  },
  // Stock adjustments (Stage 5A). Maker-checker: the creator cannot approve; approving posts the lines at once.
  {
    method: "GET",
    pattern: /^\/api\/v1\/stock-adjustments$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "STOCK_ADJ.VIEW");
      const rows = (await ctx.db.query(
        `SELECT a.adjustment_id, a.doc_number, to_char(a.doc_date, 'YYYY-MM-DD') AS doc_date, a.status, a.plant_id, p.code AS plant_code,
                (SELECT count(*)::int FROM stock_adjustment_line l WHERE l.adjustment_id = a.adjustment_id) AS line_count
           FROM stock_adjustment a JOIN plant p ON p.plant_id = a.plant_id
          WHERE a.company_id = $1 ORDER BY a.doc_date DESC, a.doc_number DESC`,
        [s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/stock-adjustments\/[0-9a-fA-F-]{36}$/,
    handler: async (ctx, path) => {
      const id = requireUuid(path.split("/")[4], "adjustment id");
      const s = await requirePermission(ctx, "STOCK_ADJ.VIEW");
      const head = (await ctx.db.query(
        `SELECT a.adjustment_id, a.doc_number, to_char(a.doc_date, 'YYYY-MM-DD') AS doc_date, a.status, a.remarks, a.plant_id,
                a.created_by, a.approved_by, to_char(a.approved_at, 'YYYY-MM-DD HH24:MI') AS approved_at
           FROM stock_adjustment a WHERE a.adjustment_id = $1 AND a.company_id = $2`,
        [id, s.companyId],
      )).rows[0];
      if (!head) throw new HttpError(404, "NOT_FOUND", "stock adjustment not found");
      const lines = (await ctx.db.query(
        `SELECT l.line_id, l.line_no, l.warehouse_id, w.code AS warehouse_code, l.item_id, i.code AS item_code, i.description,
                l.qty::text AS qty, l.unit_cost::text AS unit_cost, l.reason_code, l.remarks
           FROM stock_adjustment_line l
           JOIN warehouse w ON w.warehouse_id = l.warehouse_id
           JOIN item i ON i.item_id = l.item_id
          WHERE l.adjustment_id = $1 ORDER BY l.line_no`,
        [id],
      )).rows;
      return { status: 200, body: { ...head, lines } };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/stock-adjustments$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "STOCK_ADJ.CREATE");
      const b = bodyObject(ctx.body);
      const plant = requireUuid(b.plant_id, "plant_id");
      const fy = requireUuid(b.fy_id, "fy_id");
      if (typeof b.doc_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.doc_date)) throw new HttpError(400, "VALIDATION", "doc_date must be a date (YYYY-MM-DD)");
      if (!Array.isArray(b.lines) || b.lines.length === 0) throw new HttpError(400, "VALIDATION", "at least one line is needed");
      return idempotentWrite(ctx, s, path, async (c) => {
        const plantOk = (await c.query(`SELECT 1 FROM plant WHERE plant_id=$1 AND company_id=$2 AND is_active`, [plant, s.companyId])).rowCount;
        if (!plantOk) throw new HttpError(400, "REFERENCE", "plant does not exist, or is deactivated, in this company");
        const lines: { warehouse: string; item: string; qty: string; unit_cost: string | null; reason: string; remarks: string | null }[] = [];
        for (const [i, raw] of (b.lines as unknown[]).entries()) {
          const where = `line ${i + 1}`;
          const l = bodyObject(raw);
          const warehouse = requireUuid(l.warehouse_id, `${where} warehouse_id`);
          const item = requireUuid(l.item_id, `${where} item_id`);
          const qtyText = typeof l.qty === "number" ? String(l.qty) : typeof l.qty === "string" ? l.qty : "";
          if (!/^-?\d+(\.\d{1,3})?$/.test(qtyText) || Number(qtyText) === 0) throw new HttpError(400, "VALIDATION", `${where} qty must be a non-zero quantity with up to 3 decimals; use a minus sign to reduce stock`);
          const reason = typeof l.reason_code === "string" ? l.reason_code : "";
          if (!["FOUND", "COUNT", "DAMAGED", "EXPIRED", "LOST", "OTHER"].includes(reason)) throw new HttpError(400, "VALIDATION", `${where} reason_code must be one of FOUND, COUNT, DAMAGED, EXPIRED, LOST, OTHER`);
          let unitCost: string | null = null;
          if (l.unit_cost !== undefined && l.unit_cost !== null && l.unit_cost !== "") {
            const uc = typeof l.unit_cost === "number" ? String(l.unit_cost) : String(l.unit_cost);
            if (!/^\d+(\.\d{1,4})?$/.test(uc)) throw new HttpError(400, "VALIDATION", `${where} unit_cost must be an amount of zero or more`);
            unitCost = uc;
          }
          if (Number(qtyText) > 0 && unitCost === null) throw new HttpError(400, "VALIDATION", `${where} is an increase, so it needs a unit_cost`);
          const wPlant = (await c.query(`SELECT plant_id FROM warehouse WHERE warehouse_id=$1 AND company_id=$2`, [warehouse, s.companyId])).rows[0]?.plant_id;
          if (wPlant !== plant) throw new HttpError(400, "REFERENCE", `${where} warehouse must belong to the chosen plant`);
          const itemOk = (await c.query(`SELECT 1 FROM item WHERE item_id=$1 AND company_id=$2 AND is_active`, [item, s.companyId])).rowCount;
          if (!itemOk) throw new HttpError(400, "REFERENCE", `${where} item does not exist, or is deactivated, in this company`);
          lines.push({ warehouse, item, qty: qtyText, unit_cost: unitCost, reason, remarks: typeof l.remarks === "string" && l.remarks.trim() ? l.remarks.trim() : null });
        }
        const docNo = (await c.query(`SELECT next_doc_number($1, $2, $3, 'ADJ', NULL) AS n`, [s.companyId, plant, fy])).rows[0].n as string;
        const id = (await c.query(
          `INSERT INTO stock_adjustment (company_id, plant_id, fy_id, doc_number, doc_date, remarks, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING adjustment_id`,
          [s.companyId, plant, fy, docNo, b.doc_date, typeof b.remarks === "string" ? b.remarks : null, s.userId],
        )).rows[0].adjustment_id as string;
        for (const [i, l] of lines.entries()) {
          await c.query(
            `INSERT INTO stock_adjustment_line (adjustment_id, company_id, line_no, warehouse_id, item_id, qty, unit_cost, reason_code, remarks)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [id, s.companyId, i + 1, l.warehouse, l.item, l.qty, l.unit_cost, l.reason, l.remarks],
          );
        }
        return { status: 201, body: { adjustment_id: id, doc_number: docNo, status: "DRAFT", lines: lines.length } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/stock-adjustments\/[0-9a-fA-F-]{36}\/approve$/,
    handler: async (ctx, path) => {
      const id = requireUuid(path.split("/")[4], "adjustment id");
      const s = await requirePermission(ctx, "STOCK_ADJ.CREATE");
      return idempotentWrite(ctx, s, path, async (c) => {
        const gate = await approvalGate(c, s, "STOCK_ADJUSTMENT", id);
        if (gate && !gate.final) return { status: 200, body: await awaitingBody(c, "STOCK_ADJUSTMENT", id, gate) };
        await c.query(`SELECT approve_and_post_stock_adjustment($1, $2)`, [id, s.userId]);
        const row = (await c.query(
          `SELECT adjustment_id, doc_number, status, approved_by, to_char(approved_at, 'YYYY-MM-DD HH24:MI') AS approved_at
             FROM stock_adjustment WHERE adjustment_id = $1`,
          [id],
        )).rows[0];
        return { status: 200, body: row };
      });
    },
  },
  // Stock transfers (Stage 5A): DRAFT -> APPROVED -> IN_TRANSIT (dispatch) -> RECEIVED.
  {
    method: "GET",
    pattern: /^\/api\/v1\/stock-transfers$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "STOCK_TRF.VIEW");
      const rows = (await ctx.db.query(
        `SELECT t.transfer_id, t.doc_number, to_char(t.doc_date, 'YYYY-MM-DD') AS doc_date, t.status, t.from_warehouse_id, t.to_warehouse_id,
                fw.code AS from_code, tw.code AS to_code,
                (SELECT count(*)::int FROM stock_transfer_line l WHERE l.transfer_id = t.transfer_id) AS line_count
           FROM stock_transfer t
           JOIN warehouse fw ON fw.warehouse_id = t.from_warehouse_id
           JOIN warehouse tw ON tw.warehouse_id = t.to_warehouse_id
          WHERE t.company_id = $1 ORDER BY t.doc_date DESC, t.doc_number DESC`,
        [s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/stock-transfers\/[0-9a-fA-F-]{36}$/,
    handler: async (ctx, path) => {
      const id = requireUuid(path.split("/")[4], "transfer id");
      const s = await requirePermission(ctx, "STOCK_TRF.VIEW");
      const head = (await ctx.db.query(
        `SELECT t.transfer_id, t.doc_number, to_char(t.doc_date, 'YYYY-MM-DD') AS doc_date, t.status, t.remarks,
                t.from_warehouse_id, fw.code AS from_code, t.to_warehouse_id, tw.code AS to_code,
                to_char(t.approved_at, 'YYYY-MM-DD HH24:MI') AS approved_at, to_char(t.dispatched_at, 'YYYY-MM-DD HH24:MI') AS dispatched_at,
                to_char(t.received_at, 'YYYY-MM-DD HH24:MI') AS received_at
           FROM stock_transfer t
           JOIN warehouse fw ON fw.warehouse_id = t.from_warehouse_id
           JOIN warehouse tw ON tw.warehouse_id = t.to_warehouse_id
          WHERE t.transfer_id = $1 AND t.company_id = $2`,
        [id, s.companyId],
      )).rows[0];
      if (!head) throw new HttpError(404, "NOT_FOUND", "stock transfer not found");
      const lines = (await ctx.db.query(
        `SELECT l.line_no, l.item_id, i.code AS item_code, i.description, l.qty::text AS qty,
                l.dispatched_value::text AS dispatched_value
           FROM stock_transfer_line l JOIN item i ON i.item_id = l.item_id
          WHERE l.transfer_id = $1 ORDER BY l.line_no`,
        [id],
      )).rows;
      return { status: 200, body: { ...head, lines } };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/stock-transfers$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "STOCK_TRF.CREATE");
      const b = bodyObject(ctx.body);
      const fy = requireUuid(b.fy_id, "fy_id");
      const from = requireUuid(b.from_warehouse_id, "from_warehouse_id");
      const to = requireUuid(b.to_warehouse_id, "to_warehouse_id");
      if (from === to) throw new HttpError(400, "VALIDATION", "the sending and receiving stores must be different");
      if (typeof b.doc_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.doc_date)) throw new HttpError(400, "VALIDATION", "doc_date must be a date (YYYY-MM-DD)");
      if (!Array.isArray(b.lines) || b.lines.length === 0) throw new HttpError(400, "VALIDATION", "at least one line is needed");
      return idempotentWrite(ctx, s, path, async (c) => {
        const fromPlant = (await c.query(`SELECT plant_id FROM warehouse WHERE warehouse_id=$1 AND company_id=$2 AND is_active`, [from, s.companyId])).rows[0]?.plant_id as string | undefined;
        const toPlant = (await c.query(`SELECT plant_id FROM warehouse WHERE warehouse_id=$1 AND company_id=$2 AND is_active`, [to, s.companyId])).rows[0]?.plant_id as string | undefined;
        if (!fromPlant) throw new HttpError(400, "REFERENCE", "from_warehouse_id does not exist, or is deactivated, in this company");
        if (!toPlant) throw new HttpError(400, "REFERENCE", "to_warehouse_id does not exist, or is deactivated, in this company");
        const lines: { item: string; qty: string }[] = [];
        for (const [i, raw] of (b.lines as unknown[]).entries()) {
          const where = `line ${i + 1}`;
          const l = bodyObject(raw);
          const item = requireUuid(l.item_id, `${where} item_id`);
          const qty = requireQty(l.qty, `${where} qty`);
          const itemOk = (await c.query(`SELECT 1 FROM item WHERE item_id=$1 AND company_id=$2 AND is_active`, [item, s.companyId])).rowCount;
          if (!itemOk) throw new HttpError(400, "REFERENCE", `${where} item does not exist, or is deactivated, in this company`);
          lines.push({ item, qty });
        }
        const docNo = (await c.query(`SELECT next_doc_number($1, $2, $3, 'TRF', NULL) AS n`, [s.companyId, fromPlant, fy])).rows[0].n as string;
        const id = (await c.query(
          `INSERT INTO stock_transfer (company_id, fy_id, doc_number, doc_date, from_warehouse_id, to_warehouse_id, remarks, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING transfer_id`,
          [s.companyId, fy, docNo, b.doc_date, from, to, typeof b.remarks === "string" ? b.remarks : null, s.userId],
        )).rows[0].transfer_id as string;
        for (const [i, l] of lines.entries()) {
          await c.query(
            `INSERT INTO stock_transfer_line (transfer_id, company_id, line_no, item_id, qty) VALUES ($1,$2,$3,$4,$5)`,
            [id, s.companyId, i + 1, l.item, l.qty],
          );
        }
        return { status: 201, body: { transfer_id: id, doc_number: docNo, status: "DRAFT", lines: lines.length } };
      });
    },
  },
  ...(["approve", "dispatch", "receive"] as const).map((action) => ({
    method: "POST",
    pattern: new RegExp(`^/api/v1/stock-transfers/[0-9a-fA-F-]{36}/${action}$`),
    handler: async (ctx: Ctx, path: string): Promise<Result> => {
      const id = requireUuid(path.split("/")[4], "transfer id");
      const s = await requirePermission(ctx, action === "approve" ? "STOCK_TRF.CREATE" : "STOCK_TRF.MOVE");
      const fn = action === "approve" ? "approve_stock_transfer" : action === "dispatch" ? "dispatch_stock_transfer" : "receive_stock_transfer";
      return idempotentWrite(ctx, s, path, async (c) => {
        if (action === "approve") {
          const gate = await approvalGate(c, s, "STOCK_TRANSFER", id);
          if (gate && !gate.final) return { status: 200, body: await awaitingBody(c, "STOCK_TRANSFER", id, gate) };
        }
        await c.query(`SELECT ${fn}($1, $2)`, [id, s.userId]);
        const row = (await c.query(
          `SELECT transfer_id, doc_number, status FROM stock_transfer WHERE transfer_id = $1`,
          [id],
        )).rows[0];
        return { status: 200, body: row };
      });
    },
  })),
  // Stock counts (Stage 5B). The count records what is physically there; approval posts the variance.
  {
    method: "GET",
    pattern: /^\/api\/v1\/stock-counts$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "STOCK_COUNT.VIEW");
      const rows = (await ctx.db.query(
        `SELECT c.count_id, c.doc_number, to_char(c.doc_date, 'YYYY-MM-DD') AS doc_date, c.status, c.plant_id, p.code AS plant_code, w.code AS warehouse_code,
                (SELECT count(*)::int FROM stock_count_line l WHERE l.count_id = c.count_id) AS line_count
           FROM stock_count c JOIN plant p ON p.plant_id = c.plant_id JOIN warehouse w ON w.warehouse_id = c.warehouse_id
          WHERE c.company_id = $1 ORDER BY c.doc_date DESC, c.doc_number DESC`,
        [s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/stock-counts\/[0-9a-fA-F-]{36}$/,
    handler: async (ctx, path) => {
      const id = requireUuid(path.split("/")[4], "count id");
      const s = await requirePermission(ctx, "STOCK_COUNT.VIEW");
      const head = (await ctx.db.query(
        `SELECT c.count_id, c.doc_number, to_char(c.doc_date, 'YYYY-MM-DD') AS doc_date, c.status, c.remarks,
                c.warehouse_id, w.code AS warehouse_code, to_char(c.approved_at, 'YYYY-MM-DD HH24:MI') AS approved_at
           FROM stock_count c JOIN warehouse w ON w.warehouse_id = c.warehouse_id
          WHERE c.count_id = $1 AND c.company_id = $2`,
        [id, s.companyId],
      )).rows[0];
      if (!head) throw new HttpError(404, "NOT_FOUND", "stock count not found");
      const lines = (await ctx.db.query(
        `SELECT l.line_no, l.item_id, i.code AS item_code, i.description, l.system_qty::text AS system_qty,
                l.counted_qty::text AS counted_qty, (l.counted_qty - l.system_qty)::text AS variance,
                l.unit_cost::text AS unit_cost, l.posted_variance::text AS posted_variance
           FROM stock_count_line l JOIN item i ON i.item_id = l.item_id
          WHERE l.count_id = $1 ORDER BY l.line_no`,
        [id],
      )).rows;
      return { status: 200, body: { ...head, lines } };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/stock-counts$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "STOCK_COUNT.CREATE");
      const b = bodyObject(ctx.body);
      const plant = requireUuid(b.plant_id, "plant_id");
      const fy = requireUuid(b.fy_id, "fy_id");
      const warehouse = requireUuid(b.warehouse_id, "warehouse_id");
      if (typeof b.doc_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.doc_date)) throw new HttpError(400, "VALIDATION", "doc_date must be a date (YYYY-MM-DD)");
      if (!Array.isArray(b.lines) || b.lines.length === 0) throw new HttpError(400, "VALIDATION", "at least one counted line is needed");
      return idempotentWrite(ctx, s, path, async (c) => {
        const wPlant = (await c.query(`SELECT plant_id FROM warehouse WHERE warehouse_id=$1 AND company_id=$2 AND is_active`, [warehouse, s.companyId])).rows[0]?.plant_id;
        if (wPlant !== plant) throw new HttpError(400, "REFERENCE", "the counted store must belong to the chosen plant");
        const lines = await countLinesFor(c, s.companyId, warehouse, b.lines);
        const docNo = (await c.query(`SELECT next_doc_number($1, $2, $3, 'CNT', NULL) AS n`, [s.companyId, plant, fy])).rows[0].n as string;
        const id = (await c.query(
          `INSERT INTO stock_count (company_id, plant_id, fy_id, warehouse_id, doc_number, doc_date, remarks, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING count_id`,
          [s.companyId, plant, fy, warehouse, docNo, b.doc_date, typeof b.remarks === "string" ? b.remarks : null, s.userId],
        )).rows[0].count_id as string;
        for (const [i, l] of lines.entries()) {
          await c.query(
            `INSERT INTO stock_count_line (count_id, company_id, line_no, item_id, system_qty, counted_qty, unit_cost)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [id, s.companyId, i + 1, l.item, l.system, l.counted, l.cost],
          );
        }
        return { status: 201, body: { count_id: id, doc_number: docNo, status: "DRAFT", lines: lines.length } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/stock-counts\/[0-9a-fA-F-]{36}\/approve$/,
    handler: async (ctx, path) => {
      const id = requireUuid(path.split("/")[4], "count id");
      const s = await requirePermission(ctx, "STOCK_COUNT.CREATE");
      return idempotentWrite(ctx, s, path, async (c) => {
        const gate = await approvalGate(c, s, "STOCK_COUNT", id);
        if (gate && !gate.final) return { status: 200, body: await awaitingBody(c, "STOCK_COUNT", id, gate) };
        await c.query(`SELECT approve_and_post_stock_count($1, $2)`, [id, s.userId]);
        const row = (await c.query(
          `SELECT count_id, doc_number, status, approved_by, to_char(approved_at, 'YYYY-MM-DD HH24:MI') AS approved_at
             FROM stock_count WHERE count_id = $1`,
          [id],
        )).rows[0];
        return { status: 200, body: row };
      });
    },
  },
  // Reconciliation: stock on hand against the ledger, and value against the costing layers. Clean when both lists are empty.
  {
    method: "GET",
    pattern: /^\/api\/v1\/stock-reconciliation$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "STOCK_COUNT.VIEW");
      const quantity = (await ctx.db.query(
        `SELECT w.code AS warehouse_code, i.code AS item_code, r.balance_qty::text AS balance_qty,
                r.ledger_qty::text AS ledger_qty, r.difference::text AS difference
           FROM reconcile_stock($1) r JOIN warehouse w ON w.warehouse_id = r.warehouse_id JOIN item i ON i.item_id = r.item_id`,
        [s.companyId],
      )).rows;
      const value = (await ctx.db.query(
        `SELECT w.code AS warehouse_code, i.code AS item_code, r.balance_qty::text AS balance_qty, r.layer_qty::text AS layer_qty,
                r.balance_value::text AS balance_value, r.layer_value::text AS layer_value
           FROM reconcile_layers($1) r JOIN warehouse w ON w.warehouse_id = r.out_warehouse JOIN item i ON i.item_id = r.out_item`,
        [s.companyId],
      )).rows;
      return { status: 200, body: { checked_at: new Date().toISOString(), clean: quantity.length === 0 && value.length === 0, quantity_differences: quantity, value_differences: value } };
    },
  },
  // Stage 5 part 1: negative stock exception requests. Only the admin role can decide them (STOCK_NEG.APPROVE).
  {
    method: "POST",
    pattern: /^\/api\/v1\/negative-stock-exceptions$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "STOCK_NEG.REQUEST");
      const b = bodyObject(ctx.body);
      const warehouse = requireUuid(b.warehouse_id, "warehouse_id");
      const item = requireUuid(b.item_id, "item_id");
      const qty = requireQty(b.qty, "qty");
      const sourceType = typeof b.source_doc_type === "string" ? b.source_doc_type : "";
      if (!["JOB_CARD_ISSUE", "JOB_CARD_OUTPUT", "STOCK_ADJUSTMENT", "STOCK_TRANSFER"].includes(sourceType)) {
        throw new HttpError(400, "VALIDATION", "source_doc_type must be a job card issue, job card output, stock adjustment or stock transfer");
      }
      const sourceId = requireUuid(b.source_doc_id, "source_doc_id");
      const reason = typeof b.reason === "string" ? b.reason.trim() : "";
      if (!reason) throw new HttpError(400, "REASON_REQUIRED", "a reason is required for a negative stock request");
      return idempotentWrite(ctx, s, path, async (c) => {
        const wh = (await c.query(`SELECT plant_id FROM warehouse WHERE warehouse_id=$1 AND company_id=$2`, [warehouse, s.companyId])).rows[0];
        if (!wh) throw new HttpError(404, "NOT_FOUND", "warehouse not found");
        const row = (await c.query(
          `INSERT INTO stock_negative_exception (company_id, plant_id, warehouse_id, item_id, qty, source_doc_type, source_doc_id, reason, requested_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING exception_id, status`,
          [s.companyId, wh.plant_id, warehouse, item, qty, sourceType, sourceId, reason, s.userId])).rows[0];
        return { status: 201, body: row };
      });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/negative-stock-exceptions$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "STOCK_NEG.REQUEST");
      const rows = (await ctx.db.query(
        `SELECT e.exception_id, w.code AS warehouse_code, i.code AS item_code, e.qty::text AS qty, e.source_doc_type, e.reason, e.status,
                r.display_name AS requested_by, a.display_name AS decided_by,
                to_char(e.requested_at, 'YYYY-MM-DD HH24:MI') AS requested_at
           FROM stock_negative_exception e
           JOIN warehouse w ON w.warehouse_id = e.warehouse_id
           JOIN item i ON i.item_id = e.item_id
           JOIN app_user r ON r.user_id = e.requested_by
           LEFT JOIN app_user a ON a.user_id = e.approved_by
          WHERE e.company_id = $1
          ORDER BY e.requested_at DESC`, [s.companyId])).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/negative-stock-exceptions\/[0-9a-fA-F-]{36}\/(approve|reject)$/,
    handler: async (ctx, path) => {
      const parts = path.split("/");
      const id = requireUuid(parts[4], "exception id");
      const reject = parts[5] === "reject";
      const s = await requirePermission(ctx, "STOCK_NEG.APPROVE");
      return idempotentWrite(ctx, s, path, async (c) => {
        await c.query(`SELECT decide_negative_exception($1, $2, $3)`, [id, s.userId, reject]);
        const row = (await c.query(
          `SELECT exception_id, status FROM stock_negative_exception WHERE exception_id=$1`, [id])).rows[0];
        return { status: 200, body: row };
      });
    },
  },
  // Stage 5 part 3: cost variances from receipts that settled a negative balance (read only).
  {
    method: "GET",
    pattern: /^\/api\/v1\/stock-cost-variances$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "STOCK_ADJ.VIEW");
      const rows = (await ctx.db.query(
        `SELECT v.variance_id, p.code AS plant_code, w.code AS warehouse_code, i.code AS item_code,
                v.receipt_ledger_id, l.source_doc_type AS receipt_doc_type, l.movement_type AS receipt_movement,
                to_char(l.posted_at, 'YYYY-MM-DD') AS receipt_date,
                v.settled_qty::text AS settled_qty, v.cover_value::text AS cover_value,
                v.purchase_value::text AS purchase_value, v.variance_amount::text AS variance_amount
           FROM stock_cost_variance v
           JOIN plant p ON p.plant_id = v.plant_id
           JOIN warehouse w ON w.warehouse_id = v.warehouse_id
           JOIN item i ON i.item_id = v.item_id
           JOIN stock_ledger l ON l.ledger_id = v.receipt_ledger_id
          WHERE v.company_id = $1
          ORDER BY v.created_at DESC`, [s.companyId])).rows;
      const total = (await ctx.db.query(
        `SELECT COALESCE(SUM(variance_amount),0)::numeric(18,2)::text AS total FROM stock_cost_variance WHERE company_id = $1`,
        [s.companyId])).rows[0].total;
      return { status: 200, body: { total_variance: total, rows } };
    },
  },
  // Draft cancel and draft count editing. Posted documents are never changed.
  {
    method: "PUT",
    pattern: /^\/api\/v1\/stock-counts\/[0-9a-fA-F-]{36}$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "STOCK_COUNT.CREATE");
      const id = requireUuid(path.split("/")[4], "count id");
      const b = bodyObject(ctx.body);
      if (!Array.isArray(b.lines) || b.lines.length === 0) throw new HttpError(400, "VALIDATION", "at least one counted line is needed");
      return idempotentWrite(ctx, s, path, async (c) => {
        const head = (await c.query(`SELECT status, warehouse_id FROM stock_count WHERE count_id=$1 AND company_id=$2 FOR UPDATE`, [id, s.companyId])).rows[0];
        if (!head) throw new HttpError(404, "NOT_FOUND", "stock count not found");
        if (head.status !== "DRAFT") throw new HttpError(400, "COUNT_NOT_DRAFT", "only a draft count can be changed");
        const lines = await countLinesFor(c, s.companyId, head.warehouse_id, b.lines);
        await c.query(`DELETE FROM stock_count_line WHERE count_id=$1`, [id]);
        for (const [i, l] of lines.entries()) {
          await c.query(
            `INSERT INTO stock_count_line (count_id, company_id, line_no, item_id, system_qty, counted_qty, unit_cost)
             VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [id, s.companyId, i + 1, l.item, l.system, l.counted, l.cost],
          );
        }
        return { status: 200, body: { count_id: id, lines: lines.length } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/stock-counts\/[0-9a-fA-F-]{36}\/cancel$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "STOCK_COUNT.CREATE");
      const id = requireUuid(path.split("/")[4], "count id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const r = await c.query(`UPDATE stock_count SET status='CANCELLED' WHERE count_id=$1 AND company_id=$2 AND status='DRAFT' RETURNING count_id`, [id, s.companyId]);
        if (!r.rowCount) throw new HttpError(400, "COUNT_NOT_DRAFT", "only a draft count can be cancelled");
        return { status: 200, body: { count_id: id, status: "CANCELLED" } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/stock-adjustments\/[0-9a-fA-F-]{36}\/cancel$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "STOCK_ADJ.CREATE");
      const id = requireUuid(path.split("/")[4], "adjustment id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const r = await c.query(`UPDATE stock_adjustment SET status='CANCELLED' WHERE adjustment_id=$1 AND company_id=$2 AND status='DRAFT' RETURNING adjustment_id`, [id, s.companyId]);
        if (!r.rowCount) throw new HttpError(400, "ADJUSTMENT_NOT_DRAFT", "only a draft adjustment can be cancelled");
        return { status: 200, body: { adjustment_id: id, status: "CANCELLED" } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/stock-transfers\/[0-9a-fA-F-]{36}\/cancel$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "STOCK_TRF.CREATE");
      const id = requireUuid(path.split("/")[4], "transfer id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const r = await c.query(`UPDATE stock_transfer SET status='CANCELLED' WHERE transfer_id=$1 AND company_id=$2 AND status='DRAFT' RETURNING transfer_id`, [id, s.companyId]);
        if (!r.rowCount) throw new HttpError(400, "TRANSFER_NOT_DRAFT", "only a draft transfer can be cancelled");
        return { status: 200, body: { transfer_id: id, status: "CANCELLED" } };
      });
    },
  },
  // Document numbering. Each (plant, financial year, document type) has one sequence.
  {
    method: "GET",
    pattern: /^\/api\/v1\/document-sequences$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "NUMBERING.VIEW");
      const rows = (await ctx.db.query(
        `SELECT ds.plant_id, p.code AS plant_code, ds.fy_id, f.code AS fy_code, ds.doc_type, ds.prefix, ds.next_value
           FROM document_sequence ds
           JOIN plant p ON p.plant_id = ds.plant_id
           JOIN financial_year f ON f.fy_id = ds.fy_id
          WHERE ds.company_id = $1
          ORDER BY f.code, p.code, ds.doc_type`,
        [s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/document-sequences$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "NUMBERING.EDIT");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = (ctx.body ?? {}) as Record<string, unknown>;
        const plant = requireUuid(b.plant_id, "plant_id");
        const fy = requireUuid(b.fy_id, "fy_id");
        if (typeof b.doc_type !== "string" || !/^[A-Z]{1,6}$/.test(b.doc_type)) {
          throw new HttpError(400, "VALIDATION", "doc_type must be 1 to 6 capital letters");
        }
        const docType = b.doc_type;
        const prefix = typeof b.prefix === "string" && b.prefix.trim() ? b.prefix.trim() : docType;
        if (!/^[A-Za-z0-9-]{1,10}$/.test(prefix)) {
          throw new HttpError(400, "VALIDATION", "prefix must be letters, digits or hyphens, up to 10 characters");
        }
        const next = b.next_value === undefined ? 1 : b.next_value;
        if (typeof next !== "number" || !Number.isInteger(next) || next < 1) {
          throw new HttpError(400, "VALIDATION", "next_value must be a whole number of 1 or more");
        }
        const plantOk = (await c.query(`SELECT 1 FROM plant WHERE plant_id = $1 AND company_id = $2`, [plant, s.companyId])).rowCount;
        const fyOk = (await c.query(`SELECT 1 FROM financial_year WHERE fy_id = $1 AND company_id = $2`, [fy, s.companyId])).rowCount;
        if (!plantOk) throw new HttpError(400, "REFERENCE", "plant_id does not exist in this company");
        if (!fyOk) throw new HttpError(400, "REFERENCE", "fy_id does not exist in this company");

        // The database trigger refuses any next_value that goes backwards (NUMBER_RESET).
        await c.query(
          `INSERT INTO document_sequence (company_id, plant_id, fy_id, doc_type, prefix, next_value)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (company_id, plant_id, fy_id, doc_type)
           DO UPDATE SET prefix = EXCLUDED.prefix, next_value = EXCLUDED.next_value`,
          [s.companyId, plant, fy, docType, prefix, next],
        );
        // Read in a second statement: the row changed in the statement above.
        const row = (await c.query(
          `SELECT plant_id, fy_id, doc_type, prefix, next_value FROM document_sequence
            WHERE company_id = $1 AND plant_id = $2 AND fy_id = $3 AND doc_type = $4`,
          [s.companyId, plant, fy, docType],
        )).rows[0];
        return { status: 200, body: row };
      });
    },
  },
  // Reference lists for dropdowns on the master screens. Any signed-in user of the company can read them.
  {
    method: "GET",
    pattern: /^\/api\/v1\/lookups\/plants$/,
    handler: async (ctx) => {
      const s = requireSession(ctx);
      const rows = (await ctx.db.query(`SELECT plant_id, code, name FROM plant WHERE company_id = $1 ORDER BY code`, [s.companyId])).rows;
      return { status: 200, body: rows };
    },
  },
  // Active users of the company, for the approval matrix screen. Needs the approval view right.
  {
    method: "GET",
    pattern: /^\/api\/v1\/lookups\/users$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "APPROVAL.VIEW");
      const rows = (await ctx.db.query(
        `SELECT user_id, username, display_name FROM app_user WHERE company_id = $1 AND is_active ORDER BY username`,
        [s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/lookups\/customers$/,
    handler: async (ctx) => {
      const s = requireSession(ctx);
      const rows = (await ctx.db.query(`SELECT customer_id, code, name FROM customer WHERE company_id = $1 AND is_active ORDER BY name`, [s.companyId])).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/lookups\/item-categories$/,
    handler: async (ctx) => {
      const s = requireSession(ctx);
      const rows = (await ctx.db.query(`SELECT category_id, code, name, item_class FROM item_category WHERE company_id = $1 ORDER BY code`, [s.companyId])).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/bom-versions\/[0-9a-fA-F-]{36}\/approve$/,
    handler: async (ctx, path) => {
      const id = path.split("/")[4];
      const s = await requirePermission(ctx, "BOM.APPROVE");
      return idempotentWrite(ctx, s, path, async (c) => {
        await c.query(`SELECT approve_bom_version($1, $2)`, [id, s.userId]);
        // Read in a second statement: the row changed in the statement above.
        const row = (await c.query(
          `SELECT bom_version_id, status, approved_by, approved_at FROM bom_version WHERE bom_version_id = $1`, [id],
        )).rows[0];
        return { status: 200, body: row };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/auth\/login$/,
    handler: async (ctx) => {
      const b = (ctx.body ?? {}) as Record<string, unknown>;
      if (typeof b.company !== "string" || typeof b.username !== "string" || typeof b.password !== "string") {
        throw new HttpError(400, "VALIDATION", "company, username and password are required");
      }
      let result;
      try {
        result = await login(ctx.db, b.company, b.username, b.password);
      } catch (err) {
        if (err instanceof AuthError) throw new HttpError(401, "INVALID_LOGIN", "Company code, user name or password is wrong.");
        throw err;
      }
      const { token, session } = result;
      return { status: 200, body: { token, user: { id: session.userId, username: session.username } } };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/approval-grants$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "APPROVAL.VIEW");
      const rows = (await ctx.db.query(
        `SELECT g.approval_grant_id, g.user_id, u.username, u.display_name, g.approval_type, g.granted_at
           FROM approval_grant g JOIN app_user u ON u.user_id = g.user_id
          WHERE g.company_id = $1 AND g.revoked_at IS NULL
          ORDER BY g.approval_type, u.username`,
        [s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/approval-grants$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "APPROVAL.MANAGE");
      const b = (ctx.body ?? {}) as Record<string, unknown>;
      if (typeof b.user_id !== "string" || !/^[0-9a-fA-F-]{36}$/.test(b.user_id)) {
        throw new HttpError(400, "VALIDATION", "user_id is required");
      }
      if (!APPROVAL_TYPES.includes(b.approval_type as string)) {
        throw new HttpError(400, "VALIDATION", `approval_type must be one of ${APPROVAL_TYPES.join(", ")}`);
      }
      return idempotentWrite(ctx, s, path, async (c) => {
        const user = (await c.query(
          `SELECT user_id FROM app_user WHERE user_id = $1 AND company_id = $2 AND is_active`, [b.user_id, s.companyId],
        )).rows[0];
        if (!user) throw new HttpError(400, "REFERENCE", "that user is not an active user of this company");
        const id = (await c.query(
          `INSERT INTO approval_grant (company_id, user_id, approval_type, granted_by)
           VALUES ($1, $2, $3, $4) RETURNING approval_grant_id`,
          [s.companyId, b.user_id, b.approval_type, s.userId],
        )).rows[0].approval_grant_id as string;
        return { status: 201, body: { approval_grant_id: id } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/approval-grants\/[0-9a-fA-F-]{36}\/revoke$/,
    handler: async (ctx, path) => {
      const id = path.split("/")[4];
      const s = await requirePermission(ctx, "APPROVAL.MANAGE");
      return idempotentWrite(ctx, s, path, async (c) => {
        const r = await c.query(
          `UPDATE approval_grant SET revoked_by = $3, revoked_at = now()
            WHERE approval_grant_id = $1 AND company_id = $2 AND revoked_at IS NULL`,
          [id, s.companyId, s.userId],
        );
        if (!r.rowCount) throw new HttpError(404, "NOT_FOUND", "no active grant with that number");
        return { status: 200, body: { approval_grant_id: id, revoked: true } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/auth\/forgot-password$/,
    handler: async (ctx) => {
      const b = (ctx.body ?? {}) as Record<string, unknown>;
      if (typeof b.company !== "string" || typeof b.username !== "string" || !b.company.trim() || !b.username.trim()) {
        throw new HttpError(400, "VALIDATION", "company code and user name are required");
      }
      // Same answer whether or not the account exists, so the form cannot be used to find accounts.
      const generic = {
        status: 200,
        body: { ok: true, message: "Your request has been sent to your administrator. Ask them for a reset code." },
      };
      const user = (await ctx.db.query(
        `SELECT u.user_id, u.company_id, u.display_name, u.username
           FROM app_user u JOIN company c ON c.company_id = u.company_id
          WHERE upper(c.code) = upper($1) AND u.username = $2 AND u.is_active`,
        [b.company.trim(), b.username.trim()],
      )).rows[0];
      if (!user) return generic;

      // One open request per user; a repeat request while one is open changes nothing.
      const created = await ctx.db.query(
        `INSERT INTO password_reset (user_id, status) VALUES ($1, 'REQUESTED')
         ON CONFLICT (user_id) WHERE status IN ('REQUESTED', 'CODE_ISSUED') DO NOTHING
         RETURNING reset_id`,
        [user.user_id],
      );
      if (created.rowCount) {
        // Notify the administrators who can issue codes. The email carries no code and no link.
        const admins = (await ctx.db.query(
          `SELECT u.email FROM app_user u
            WHERE u.company_id = $1 AND u.is_active AND u.email IS NOT NULL
              AND user_has_permission(u.user_id, 'USER.RESET_PASSWORD')`,
          [user.company_id],
        )).rows as { email: string }[];
        for (const admin of admins) {
          const sent = await sendMail(
            admin.email,
            "TForge: password reset requested",
            `<p>${escapeHtml(user.display_name)} (user name ${escapeHtml(user.username)}) has asked for a password reset.</p>` +
              `<p>Open TForge, go to Admin and then Password reset requests. Confirm who is asking before you give them a code.</p>`,
          );
          if (!sent.sent) console.error(`reset notice not sent: ${sent.reason}`);
        }
      }
      return generic;
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/reset-requests$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "USER.RESET_PASSWORD");
      const rows = (await ctx.db.query(
        `SELECT r.reset_id, u.username, u.display_name, r.status, r.requested_at, r.code_expires_at, r.attempts
           FROM password_reset r JOIN app_user u ON u.user_id = r.user_id
          WHERE u.company_id = $1 AND r.status IN ('REQUESTED', 'CODE_ISSUED')
          ORDER BY r.requested_at`,
        [s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/reset-requests\/[0-9a-fA-F-]{36}\/code$/,
    handler: async (ctx, path) => {
      const id = path.split("/")[4];
      const s = await requirePermission(ctx, "USER.RESET_PASSWORD");
      // Not wrapped in idempotentWrite: a stored response would keep the code in plain text.
      const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
      const client = await ctx.db.connect();
      let issued: { username: string; display_name: string; user_id: string } | undefined;
      try {
        await client.query("BEGIN");
        const req = (await client.query(
          `SELECT r.reset_id, r.user_id, u.username, u.display_name
             FROM password_reset r JOIN app_user u ON u.user_id = r.user_id
            WHERE r.reset_id = $1 AND u.company_id = $2 AND r.status IN ('REQUESTED', 'CODE_ISSUED')
            FOR UPDATE OF r`,
          [id, s.companyId],
        )).rows[0];
        if (req) {
          // Replaces any earlier code for this request, and resets the attempt count.
          await client.query(
            `UPDATE password_reset
                SET status = 'CODE_ISSUED', code_hash = $2, code_expires_at = now() + interval '15 minutes',
                    attempts = 0, issued_by = $3, issued_at = now()
              WHERE reset_id = $1`,
            [id, resetCodeHash(id, code), s.userId],
          );
          await client.query(
            `INSERT INTO audit_log (company_id, user_id, action, entity_type, entity_id, after_json, reason)
             VALUES ($1, $2, 'RESET_CODE_ISSUED', 'app_user', $3, $4, 'Password reset code issued')`,
            [s.companyId, s.userId, req.user_id, JSON.stringify({ username: req.username, reset_id: id })],
          );
          issued = { username: req.username, display_name: req.display_name, user_id: req.user_id };
        }
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
      if (!issued) throw new HttpError(404, "NOT_FOUND", "no open reset request with that number");
      return {
        status: 200,
        body: { code, username: issued.username, display_name: issued.display_name, expires_in_minutes: 15 },
      };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/auth\/reset-password$/,
    handler: async (ctx) => {
      const b = (ctx.body ?? {}) as Record<string, unknown>;
      if (typeof b.company !== "string" || typeof b.username !== "string" || typeof b.code !== "string" || typeof b.password !== "string") {
        throw new HttpError(400, "VALIDATION", "company code, user name, code and new password are required");
      }
      if (b.password.length < 12) {
        throw new HttpError(400, "VALIDATION", "the new password must be at least 12 characters");
      }
      const reject = () =>
        new HttpError(400, "RESET_INVALID", "This code is wrong, has expired or has already been used. Ask your administrator for a new code.");
      const newHash = await hashPassword(b.password);
      const client = await ctx.db.connect();
      let ok = false;
      try {
        await client.query("BEGIN");
        // The code is checked only against this user's open request, so a code for one user cannot reset another.
        const row = (await client.query(
          `SELECT r.reset_id, r.user_id, r.code_hash, r.attempts, (r.code_expires_at > now()) AS live
             FROM password_reset r
             JOIN app_user u ON u.user_id = r.user_id
             JOIN company c ON c.company_id = u.company_id
            WHERE upper(c.code) = upper($1) AND u.username = $2 AND u.is_active AND r.status = 'CODE_ISSUED'
            FOR UPDATE OF r`,
          [b.company.trim(), b.username.trim()],
        )).rows[0];
        if (row && row.live && row.attempts < RESET_MAX_ATTEMPTS) {
          const given = Buffer.from(resetCodeHash(row.reset_id, b.code.trim()));
          const expected = Buffer.from(row.code_hash as string);
          if (given.length === expected.length && timingSafeEqual(given, expected)) {
            ok = true;
            await client.query(`UPDATE password_reset SET status = 'USED', used_at = now() WHERE reset_id = $1`, [row.reset_id]);
            await client.query(`UPDATE app_user SET password_hash = $2 WHERE user_id = $1`, [row.user_id, newHash]);
            // Sign out every existing session for this user.
            await client.query(
              `UPDATE app_session SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`,
              [row.user_id],
            );
          } else {
            // A wrong code is recorded and kept, even though the request is refused.
            const attempts = (row.attempts as number) + 1;
            await client.query(
              `UPDATE password_reset
                  SET attempts = $2::integer,
                      status = CASE WHEN $2::integer >= $3::integer THEN 'CANCELLED' ELSE status END
                WHERE reset_id = $1`,
              [row.reset_id, attempts, RESET_MAX_ATTEMPTS],
            );
          }
        } else if (row && !row.live) {
          await client.query(`UPDATE password_reset SET status = 'CANCELLED' WHERE reset_id = $1`, [row.reset_id]);
        }
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
      if (!ok) throw reject();
      return { status: 200, body: { ok: true } };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/auth\/logout$/,
    handler: async (ctx) => {
      requireSession(ctx);
      return { status: 204, body: null };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/auth\/me$/,
    handler: async (ctx) => {
      const s = requireSession(ctx);
      // plants: the plants this user works in; null means all plants (management).
      const plants = await plantsAllowed(ctx.db, s);
      // permissions: the codes this user holds through any role, so the screens can show or hide tabs.
      const perms = (await ctx.db.query(
        `SELECT DISTINCT p.code FROM user_role_plant urp
           JOIN role_permission rp ON rp.role_id = urp.role_id
           JOIN permission p ON p.permission_id = rp.permission_id
          WHERE urp.user_id = $1`, [s.userId])).rows.map((r: { code: string }) => r.code);
      return { status: 200, body: { id: s.userId, username: s.username, companyId: s.companyId, plants, permissions: perms } };
    },
  },
  // Production order hierarchy: live orders by plant.
  {
    method: "GET",
    pattern: /^\/api\/v1\/dashboard\/live-orders$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const allowed = await plantsAllowed(ctx.db, s);
      const rows = (await ctx.db.query(
        `SELECT p.plant_id, p.code AS plant_code, p.name AS plant_name,
                po.production_order_id, po.doc_number, po.doc_date::text, po.status,
                i.code AS item_code, po.planned_qty::text, po.produced_qty::text
           FROM production_order po
           JOIN plant p ON p.plant_id = po.plant_id
           JOIN item i ON i.item_id = po.item_id
          WHERE po.company_id = $1
            AND po.status IN ('APPROVED', 'PARTIALLY_COMPLETED')
            AND ($2::uuid[] IS NULL OR po.plant_id = ANY($2::uuid[]))
          ORDER BY p.code, po.doc_date DESC, po.doc_number DESC`,
        [s.companyId, allowed])).rows;
      const byPlant = new Map<string, { plant_id: string; plant_code: string; plant_name: string; live_count: number; orders: unknown[] }>();
      for (const r of rows) {
        let p = byPlant.get(r.plant_id);
        if (!p) {
          p = { plant_id: r.plant_id, plant_code: r.plant_code, plant_name: r.plant_name, live_count: 0, orders: [] };
          byPlant.set(r.plant_id, p);
        }
        p.live_count += 1;
        p.orders.push({ production_order_id: r.production_order_id, doc_number: r.doc_number, doc_date: r.doc_date,
          status: r.status, item_code: r.item_code, planned_qty: r.planned_qty, produced_qty: r.produced_qty });
      }
      return { status: 200, body: [...byPlant.values()] };
    },
  },
  // One production order with everything that belongs to it.
  {
    method: "GET",
    pattern: /^\/api\/v1\/production-orders\/[^/]+\/detail$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const orderId = requireUuid(path.split("/")[4], "production order id");
      const head = (await ctx.db.query(
        `SELECT po.production_order_id, po.doc_number, po.doc_date::text, po.status, po.plant_id,
                p.code AS plant_code, p.name AS plant_name, i.code AS item_code, i.description AS item_description,
                po.planned_qty::text, po.produced_qty::text, po.close_reason, po.close_remark, po.closed_at::text
           FROM production_order po
           JOIN plant p ON p.plant_id = po.plant_id
           JOIN item i ON i.item_id = po.item_id
          WHERE po.production_order_id = $1 AND po.company_id = $2`, [orderId, s.companyId])).rows[0];
      if (!head) throw new HttpError(404, "NOT_FOUND", "production order not found");
      const jobs = (await ctx.db.query(
        `SELECT job_card_id, doc_number, status, qty::text, pending_qty::text
           FROM job_card WHERE production_order_id = $1 ORDER BY doc_number`, [orderId])).rows;
      const materials = (await ctx.db.query(
        `SELECT jc.job_card_id, jc.doc_number AS job_doc, m.job_card_material_id, m.component_item_id, i.code AS item_code,
                i.description AS item_description, m.required_qty::text, m.issued_qty::text, m.returned_qty::text,
                m.consumed_qty::text, (m.issued_qty - m.returned_qty - m.consumed_qty)::text AS at_shop_floor
           FROM job_card_material m
           JOIN job_card jc ON jc.job_card_id = m.job_card_id
           JOIN item i ON i.item_id = m.component_item_id
          WHERE jc.production_order_id = $1
          ORDER BY jc.doc_number, i.code`, [orderId])).rows;
      const recorded = (await ctx.db.query(
        `SELECT e.production_entry_id, e.entry_type, e.qty::text, e.reason_code, rm.remark, e.entered_at::text,
                jc.doc_number AS job_doc, u.username AS operator
           FROM production_entry e
           JOIN job_card jc ON jc.job_card_id = e.job_card_id
           LEFT JOIN production_entry_remark rm ON rm.production_entry_id = e.production_entry_id
           LEFT JOIN app_user u ON u.user_id = e.operator_id
          WHERE e.production_order_id = $1 AND e.entry_type IN ('PRODUCED', 'REJECTED', 'SCRAP')
          ORDER BY e.entered_at, e.production_entry_id`, [orderId])).rows;
      const returns = (await ctx.db.query(
        `SELECT r.return_request_id, r.job_card_id, jc.doc_number AS job_doc, r.status, r.created_at::text,
                r.decided_at::text, r.decision_remark,
                COALESCE((SELECT json_agg(json_build_object('item_code', i.code, 'item_description', i.description, 'qty', l.qty::text) ORDER BY i.code)
                            FROM material_return_line l JOIN item i ON i.item_id = l.item_id
                           WHERE l.return_request_id = r.return_request_id), '[]'::json) AS lines
           FROM material_return_request r
           JOIN job_card jc ON jc.job_card_id = r.job_card_id
          WHERE r.production_order_id = $1
          ORDER BY r.created_at`, [orderId])).rows;
      return { status: 200, body: { order: head, job_cards: jobs, materials, recorded, returns } };
    },
  },
  // Close the order. Every job card must be completed. A short order needs a reason and a remark.
  // Material still at the shop floor goes into return requests for the store to confirm.
  {
    method: "POST",
    pattern: /^\/api\/v1\/production-orders\/[^/]+\/close$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.CLOSE");
      const orderId = requireUuid(path.split("/")[4], "production order id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const order = (await c.query(
          `SELECT status, planned_qty::text, plant_id FROM production_order
            WHERE production_order_id = $1 AND company_id = $2 FOR UPDATE`, [orderId, s.companyId])).rows[0];
        if (!order) throw new HttpError(404, "NOT_FOUND", "production order not found");
        if (order.status !== "APPROVED" && order.status !== "PARTIALLY_COMPLETED") {
          throw new HttpError(400, "BUSINESS_RULE", `this order is already ${order.status}`);
        }
        const jobs = (await c.query(
          `SELECT job_card_id, doc_number, status FROM job_card WHERE production_order_id = $1 ORDER BY doc_number FOR UPDATE`, [orderId])).rows;
        if (jobs.length === 0) throw new HttpError(400, "BUSINESS_RULE", "cut a job card before closing this order");
        const open = jobs.find((j: { status: string }) => j.status !== "COMPLETED");
        if (open) throw new HttpError(400, "BUSINESS_RULE", `complete job card ${open.doc_number} first (it is ${open.status})`);
        const good = (await c.query(
          `SELECT COALESCE(SUM(qty), 0)::text AS q FROM production_entry WHERE production_order_id = $1 AND entry_type = 'PRODUCED'`,
          [orderId])).rows[0].q as string;
        const short = Number(good) < Number(order.planned_qty);
        const reasonCode = typeof b.reason_code === "string" ? b.reason_code : "";
        const remark = typeof b.remark === "string" ? b.remark.trim() : "";
        if (short) {
          if (!reasonCode) throw new HttpError(400, "REASON_REQUIRED", `only ${good} of ${order.planned_qty} is good, so a reason is needed`);
          if (!remark) throw new HttpError(400, "REASON_REQUIRED", "write a remark explaining the shortfall");
          const reason = (await c.query(
            `SELECT 1 FROM production_remark_reason WHERE company_id = $1 AND code = $2 AND is_active`, [s.companyId, reasonCode])).rowCount;
          if (!reason) throw new HttpError(400, "VALIDATION", "unknown or inactive reason");
        }
        let requests = 0;
        for (const job of jobs) {
          const lines = (await c.query(
            `SELECT job_card_material_id, component_item_id, (issued_qty - returned_qty - consumed_qty)::text AS outstanding
               FROM job_card_material
              WHERE job_card_id = $1 AND issued_qty - returned_qty - consumed_qty > 0`, [job.job_card_id])).rows;
          if (lines.length === 0) continue;
          const req = (await c.query(
            `INSERT INTO material_return_request (company_id, plant_id, production_order_id, job_card_id, created_by)
             VALUES ($1, $2, $3, $4, $5) RETURNING return_request_id`,
            [s.companyId, order.plant_id, orderId, job.job_card_id, s.userId])).rows[0].return_request_id as string;
          for (const l of lines) {
            await c.query(
              `INSERT INTO material_return_line (return_request_id, job_card_material_id, item_id, qty) VALUES ($1, $2, $3, $4)`,
              [req, l.job_card_material_id, l.component_item_id, l.outstanding]);
          }
          requests += 1;
        }
        const status = short ? "CLOSED" : "COMPLETED";
        await c.query(
          `UPDATE production_order SET status = $2, close_reason = $3, close_remark = $4, closed_by = $5, closed_at = now()
            WHERE production_order_id = $1`,
          [orderId, status, short ? reasonCode : null, short ? remark : null, s.userId]);
        return { status: 200, body: { production_order_id: orderId, status, produced_qty: good,
          planned_qty: order.planned_qty, material_return_requests: requests } };
      });
    },
  },
  // Return requests for an order (plant-scoped by the list filter).
  {
    method: "GET",
    pattern: /^\/api\/v1\/material-return-requests$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const rows = (await ctx.db.query(
        `SELECT r.return_request_id, r.plant_id, r.production_order_id, po.doc_number AS order_doc, jc.doc_number AS job_doc,
                r.status, r.created_at::text, r.decision_remark
           FROM material_return_request r
           JOIN production_order po ON po.production_order_id = r.production_order_id
           JOIN job_card jc ON jc.job_card_id = r.job_card_id
          WHERE r.company_id = $1 ORDER BY r.created_at DESC`, [s.companyId])).rows;
      return { status: 200, body: rows };
    },
  },
  // Store confirms a return: the material goes from the shop floor back to the raw store.
  {
    method: "POST",
    pattern: /^\/api\/v1\/material-return-requests\/[^/]+\/confirm$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "STORE.CONFIRM");
      const reqId = requireUuid(path.split("/")[4], "return request id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const raw = requireUuid(b.raw_warehouse_id, "raw_warehouse_id");
        const wip = requireUuid(b.wip_warehouse_id, "wip_warehouse_id");
        const req = (await c.query(
          `SELECT job_card_id, plant_id, status FROM material_return_request WHERE return_request_id = $1 AND company_id = $2 FOR UPDATE`,
          [reqId, s.companyId])).rows[0];
        if (!req) throw new HttpError(404, "NOT_FOUND", "return request not found");
        if (req.status !== "PENDING") throw new HttpError(400, "BUSINESS_RULE", `this return is already ${req.status}`);
        const rw = (await c.query(`SELECT kind, plant_id FROM warehouse WHERE warehouse_id = $1 AND company_id = $2`, [raw, s.companyId])).rows[0];
        if (!rw || rw.kind !== "RAW" || rw.plant_id !== req.plant_id) {
          throw new HttpError(400, "VALIDATION", "the raw store must be a RAW store of this plant");
        }
        const ww = (await c.query(`SELECT kind, plant_id FROM warehouse WHERE warehouse_id = $1 AND company_id = $2`, [wip, s.companyId])).rows[0];
        if (!ww || ww.kind !== "WIP" || ww.plant_id !== req.plant_id) {
          throw new HttpError(400, "VALIDATION", "the WIP store must be a WIP store of this plant");
        }
        const lines = (await c.query(
          `SELECT item_id, qty::text FROM material_return_line WHERE return_request_id = $1`, [reqId])).rows;
        for (const l of lines) {
          await c.query(`SELECT post_shop_return($1, $2, $3, $4, $5, $6)`, [req.job_card_id, wip, raw, l.item_id, l.qty, s.userId]);
        }
        await c.query(
          `UPDATE material_return_request SET status = 'POSTED', decided_by = $2, decided_at = now() WHERE return_request_id = $1`,
          [reqId, s.userId]);
        return { status: 200, body: { return_request_id: reqId, status: "POSTED", lines: lines.length } };
      });
    },
  },
  // Store declines a return with a remark. The material stays at the shop floor until it is handled.
  {
    method: "POST",
    pattern: /^\/api\/v1\/material-return-requests\/[^/]+\/reject$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "STORE.CONFIRM");
      const reqId = requireUuid(path.split("/")[4], "return request id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const remark = typeof b.remark === "string" ? b.remark.trim() : "";
        if (!remark) throw new HttpError(400, "REASON_REQUIRED", "write the reason for declining");
        const req = (await c.query(
          `SELECT status FROM material_return_request WHERE return_request_id = $1 AND company_id = $2 FOR UPDATE`,
          [reqId, s.companyId])).rows[0];
        if (!req) throw new HttpError(404, "NOT_FOUND", "return request not found");
        if (req.status !== "PENDING") throw new HttpError(400, "BUSINESS_RULE", `this return is already ${req.status}`);
        await c.query(
          `UPDATE material_return_request SET status = 'REJECTED', decided_by = $2, decided_at = now(), decision_remark = $3
            WHERE return_request_id = $1`, [reqId, s.userId, remark]);
        return { status: 200, body: { return_request_id: reqId, status: "REJECTED" } };
      });
    },
  },
  // Financial report for one order. Owner only (REPORT.FINANCIAL).
  {
    method: "GET",
    pattern: /^\/api\/v1\/production-orders\/[^/]+\/financial$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "REPORT.FINANCIAL");
      const orderId = requireUuid(path.split("/")[4], "production order id");
      const order = (await ctx.db.query(
        `SELECT po.doc_number, po.status, po.planned_qty::text, p.code AS plant_code
           FROM production_order po JOIN plant p ON p.plant_id = po.plant_id
          WHERE po.production_order_id = $1 AND po.company_id = $2`, [orderId, s.companyId])).rows[0];
      if (!order) throw new HttpError(404, "NOT_FOUND", "production order not found");
      const totals = (await ctx.db.query(
        `WITH m AS (
            SELECT COALESCE(SUM(m.issued_value), 0) AS issued, COALESCE(SUM(m.returned_value), 0) AS returned,
                   COALESCE(SUM(m.consumed_value), 0) AS consumed
              FROM job_card_material m JOIN job_card jc ON jc.job_card_id = m.job_card_id
             WHERE jc.production_order_id = $1),
         f AS (
            SELECT COALESCE(SUM(sl.value_amount), 0) AS finished
              FROM stock_ledger sl JOIN job_card jc ON jc.job_card_id = sl.source_doc_id
             WHERE sl.source_doc_type = 'JOB_CARD_OUTPUT' AND sl.movement_type = 'RECEIPT_FG' AND jc.production_order_id = $1),
         g AS (
            SELECT COALESCE(SUM(qty) FILTER (WHERE entry_type = 'PRODUCED'), 0) AS good,
                   COALESCE(SUM(qty) FILTER (WHERE entry_type = 'REJECTED'), 0) AS rejected,
                   COALESCE(SUM(qty) FILTER (WHERE entry_type = 'SCRAP'), 0) AS scrap
              FROM production_entry WHERE production_order_id = $1)
         SELECT m.issued::text AS material_issued, m.returned::text AS material_returned, m.consumed::text AS material_consumed,
                (m.issued - m.returned - m.consumed)::text AS material_at_shop_floor, f.finished::text AS finished_goods_value,
                g.good::text AS good_qty, g.rejected::text AS rejected_qty, g.scrap::text AS scrap_qty,
                CASE WHEN g.good > 0 THEN ROUND(m.consumed / g.good, 2)::text ELSE NULL END AS material_cost_per_good_unit
           FROM m, f, g`, [orderId])).rows[0];
      const jobs = (await ctx.db.query(
        `SELECT jc.doc_number, jc.status,
                COALESCE((SELECT SUM(issued_value) FROM job_card_material WHERE job_card_id = jc.job_card_id), 0)::text AS material_issued,
                COALESCE((SELECT SUM(consumed_value) FROM job_card_material WHERE job_card_id = jc.job_card_id), 0)::text AS material_consumed,
                COALESCE((SELECT SUM(value_amount) FROM stock_ledger sl
                           WHERE sl.source_doc_type = 'JOB_CARD_OUTPUT' AND sl.source_doc_id = jc.job_card_id AND sl.movement_type = 'RECEIPT_FG'), 0)::text AS finished_goods_value
           FROM job_card jc WHERE jc.production_order_id = $1 ORDER BY jc.doc_number`, [orderId])).rows;
      return { status: 200, body: { order: { ...order, ...totals }, jobs } };
    },
  },
  // Remark reasons for short output. Admin manages them.
  {
    method: "GET",
    pattern: /^\/api\/v1\/remark-reasons$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const rows = (await ctx.db.query(
        `SELECT reason_id, code, label, is_active FROM production_remark_reason WHERE company_id = $1 ORDER BY label`, [s.companyId])).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/remark-reasons$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "ADMIN.MANAGE");
      return idempotentWrite(ctx, s, "/api/v1/remark-reasons", async (c) => {
        const b = bodyObject(ctx.body);
        const code = typeof b.code === "string" ? b.code.trim().toUpperCase().replace(/\s+/g, "_") : "";
        const label = typeof b.label === "string" ? b.label.trim() : "";
        if (!code || !label) throw new HttpError(400, "VALIDATION", "code and label are required");
        const row = (await c.query(
          `INSERT INTO production_remark_reason (company_id, code, label) VALUES ($1, $2, $3) RETURNING reason_id, code, label, is_active`,
          [s.companyId, code, label])).rows[0];
        return { status: 201, body: row };
      });
    },
  },
  {
    method: "PUT",
    pattern: /^\/api\/v1\/remark-reasons\/[^/]+$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "ADMIN.MANAGE");
      const reasonId = requireUuid(path.split("/")[4], "reason id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const label = typeof b.label === "string" ? b.label.trim() : null;
        const active = typeof b.is_active === "boolean" ? b.is_active : null;
        const row = (await c.query(
          `UPDATE production_remark_reason SET label = COALESCE($3, label), is_active = COALESCE($4, is_active)
            WHERE reason_id = $1 AND company_id = $2 RETURNING reason_id, code, label, is_active`,
          [reasonId, s.companyId, label, active])).rows[0];
        if (!row) throw new HttpError(404, "NOT_FOUND", "reason not found");
        return { status: 200, body: row };
      });
    },
  },
  // Roles and what each role may do. Admin sets these; the owner role keeps every right.
  {
    method: "GET",
    pattern: /^\/api\/v1\/roles$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "ADMIN.MANAGE");
      const roles = (await ctx.db.query(
        `SELECT r.role_id, r.code, r.name,
                COALESCE((SELECT json_agg(p.code ORDER BY p.code) FROM role_permission rp JOIN permission p ON p.permission_id = rp.permission_id
                           WHERE rp.role_id = r.role_id), '[]'::json) AS permissions
           FROM role r WHERE r.company_id = $1 ORDER BY r.code`, [s.companyId])).rows;
      const permissions = (await ctx.db.query(`SELECT code, module, action FROM permission ORDER BY code`)).rows;
      return { status: 200, body: { roles, permissions } };
    },
  },
  {
    method: "PUT",
    pattern: /^\/api\/v1\/roles\/[^/]+\/permissions$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "ADMIN.MANAGE");
      const roleId = requireUuid(path.split("/")[4], "role id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        if (!Array.isArray(b.permissions) || !b.permissions.every((p) => typeof p === "string")) {
          throw new HttpError(400, "VALIDATION", "permissions must be a list of permission codes");
        }
        const codes = [...new Set(b.permissions as string[])];
        const role = (await c.query(`SELECT code FROM role WHERE role_id = $1 AND company_id = $2 FOR UPDATE`, [roleId, s.companyId])).rows[0];
        if (!role) throw new HttpError(404, "NOT_FOUND", "role not found");
        if (role.code === "OWNER") throw new HttpError(400, "BUSINESS_RULE", "the owner role keeps every right");
        const known = (await c.query(`SELECT code FROM permission WHERE code = ANY($1::text[])`, [codes])).rows.map((r: { code: string }) => r.code);
        if (known.length !== codes.length) throw new HttpError(400, "VALIDATION", "one or more permission codes are unknown");
        // Keep the signed-in user's own access to this screen.
        const ownRole = (await c.query(
          `SELECT 1 FROM user_role_plant WHERE user_id = $1 AND role_id = $2`, [s.userId, roleId])).rowCount;
        if (ownRole && !codes.includes("ADMIN.MANAGE")) {
          throw new HttpError(400, "BUSINESS_RULE", "you cannot remove admin rights from your own role");
        }
        await c.query(`DELETE FROM role_permission WHERE role_id = $1`, [roleId]);
        await c.query(
          `INSERT INTO role_permission (role_id, permission_id)
           SELECT $1, permission_id FROM permission WHERE code = ANY($2::text[])`, [roleId, codes]);
        return { status: 200, body: { role_id: roleId, permissions: codes } };
      });
    },
  },
];

for (const res of resources) {
  const base = `/api/v1/${res.path}`;
  const escaped = base.replace(/\//g, "\\/");
  routes.push({
    method: "GET",
    pattern: new RegExp(`^${escaped}$`),
    handler: (ctx) => listRecords(ctx, res),
  });
  routes.push({
    method: "POST",
    pattern: new RegExp(`^${escaped}$`),
    handler: (ctx, path) => createRecord(ctx, res, path),
  });
  routes.push({
    method: "PATCH",
    pattern: new RegExp(`^${escaped}\\/[0-9a-fA-F-]{36}$`),
    handler: (ctx, path) => updateRecord(ctx, res, path, path.split("/").pop() ?? ""),
  });
}

// ------------------------------------------------------------
// Purchase side: inspections, rejects and purchase returns (decision D1)
// Every quantity and value is computed in the database, never here.
// ------------------------------------------------------------

const QTY_PATTERN = /^\d+(\.\d{1,3})?$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Point 3: returns the address id to store on a sales order, or null when the customer has none of that kind.
async function pickCustomerAddress(c: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }, customerId: string, kind: "BILL_TO" | "SHIP_TO", given: unknown): Promise<string | null> {
  if (given !== undefined && given !== null && given !== "") {
    if (typeof given !== "string" || !UUID_PATTERN.test(given)) {
      throw new HttpError(400, "VALIDATION", `the ${kind === "BILL_TO" ? "bill-to" : "ship-to"} address is not valid`);
    }
    const ok = await c.query(`SELECT 1 FROM customer_address WHERE address_id = $1 AND customer_id = $2 AND kind = $3 AND is_active`, [given, customerId, kind]);
    if (ok.rows.length === 0) {
      throw new HttpError(400, "VALIDATION", `the ${kind === "BILL_TO" ? "bill-to" : "ship-to"} address does not belong to this customer`);
    }
    return given;
  }
  const d = await c.query(`SELECT address_id FROM customer_address WHERE customer_id = $1 AND kind = $2 AND is_default AND is_active`, [customerId, kind]);
  return d.rows.length ? (d.rows[0].address_id as string) : null;
}

// Point 16: active minutes of one operation. Time counts from START or RESUME to PAUSE or COMPLETE; paused time is left out.
// A running operation counts up to `now`.
export function operationActiveMinutes(entries: { type: string; at: Date }[], now: Date): number {
  let activeMs = 0;
  let since: Date | null = null;
  for (const e of entries) {
    if (e.type === "START" || e.type === "RESUME") {
      if (since === null) since = e.at;
    } else if (e.type === "PAUSE" || e.type === "COMPLETE") {
      if (since !== null) { activeMs += e.at.getTime() - since.getTime(); since = null; }
    }
  }
  if (since !== null) activeMs += now.getTime() - since.getTime();
  return Math.round((activeMs / 60000) * 10) / 10;
}

async function jobOperationTimes(db: Pool, companyId: string, jobId: string, now: Date) {
  const rows = (await db.query(
    `SELECT jo.job_card_operation_id, jo.operation_id, o.code, o.name, jo.seq_no, jo.status,
            to_char(jo.started_at, 'YYYY-MM-DD HH24:MI') AS started_at, to_char(jo.finished_at, 'YYYY-MM-DD HH24:MI') AS finished_at
       FROM job_card_operation jo JOIN operation o ON o.operation_id = jo.operation_id
      WHERE jo.job_card_id = $1 AND jo.company_id = $2 ORDER BY jo.seq_no`,
    [jobId, companyId])).rows;
  const entries = (await db.query(
    `SELECT operation_id, entry_type, entered_at FROM production_entry
      WHERE job_card_id = $1 AND operation_id IS NOT NULL AND entry_type IN ('START','PAUSE','RESUME','COMPLETE')
      ORDER BY entered_at, production_entry_id`,
    [jobId])).rows as { operation_id: string; entry_type: string; entered_at: Date }[];
  const byOp = new Map<string, { type: string; at: Date }[]>();
  for (const e of entries) {
    const list = byOp.get(e.operation_id) ?? [];
    list.push({ type: e.entry_type, at: new Date(e.entered_at) });
    byOp.set(e.operation_id, list);
  }
  const ops = rows.map((r) => ({
    operation_code: r.code as string,
    operation_name: r.name as string,
    seq_no: Number(r.seq_no),
    status: r.status as string,
    started_at: r.started_at as string | null,
    finished_at: r.finished_at as string | null,
    active_minutes: operationActiveMinutes(byOp.get(r.operation_id as string) ?? [], now).toFixed(1),
  }));
  const total = ops.reduce((acc, o) => acc + Number(o.active_minutes), 0);
  return { operations: ops, job_active_minutes: total.toFixed(1) };
}

// Point 18: Tally export. Only four vouchers go to Tally: sales, sales return, purchase and purchase return.
// Ledger names must match the ledgers in the Tally company. Change them here if the Tally company uses other names.
export const TALLY_LEDGERS = {
  sales: "Sales", salesReturn: "Sales Return", purchase: "Purchase", purchaseReturn: "Purchase Return",
  cgst: "Output CGST", sgst: "Output SGST", igst: "Output IGST", roundOff: "Round Off",
};
type TallyEntry = { ledger: string; amount: string; debit: boolean }; // amount: positive decimal text
export interface TallyVoucher { type: "Sales" | "Sales Return" | "Purchase" | "Purchase Return"; date: string; number: string; party: string; entries: TallyEntry[] }

const paise = (x: string) => Math.round(Number(x) * 100);
export function tallyEscape(v: string): string {
  return v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
export function tallyDate(iso: string): string { return iso.replace(/-/g, ""); }

/** Checks a voucher balances (debits equal credits) before it is written. */
export function tallyBalanced(v: TallyVoucher): boolean {
  const net = v.entries.reduce((acc, e) => acc + (e.debit ? paise(e.amount) : -paise(e.amount)), 0);
  return net === 0;
}

export function tallyVoucherXml(v: TallyVoucher): string {
  const lines = v.entries.map((e) => `        <ALLLEDGERENTRIES.LIST>
          <LEDGERNAME>${tallyEscape(e.ledger)}</LEDGERNAME>
          <ISDEEMEDPOSITIVE>${e.debit ? "Yes" : "No"}</ISDEEMEDPOSITIVE>
          <AMOUNT>${e.debit ? "-" : ""}${Number(e.amount).toFixed(2)}</AMOUNT>
        </ALLLEDGERENTRIES.LIST>`).join("\n");
  return `      <TALLYMESSAGE xmlns:UDF="TallyUDF">
      <VOUCHER VCHTYPE="${tallyEscape(v.type)}" ACTION="Create" OBJVIEW="Accounting Voucher View">
        <DATE>${tallyDate(v.date)}</DATE>
        <VOUCHERTYPENAME>${tallyEscape(v.type)}</VOUCHERTYPENAME>
        <VOUCHERNUMBER>${tallyEscape(v.number)}</VOUCHERNUMBER>
        <PARTYLEDGERNAME>${tallyEscape(v.party)}</PARTYLEDGERNAME>
        <EFFECTIVEDATE>${tallyDate(v.date)}</EFFECTIVEDATE>
${lines}
      </VOUCHER>
      </TALLYMESSAGE>`;
}

export async function tallyExportXml(db: Pool, companyId: string, from: string, to: string): Promise<{ xml: string; vouchers: number; skipped: string[] }> {
  const vouchers: TallyVoucher[] = [];
  const skipped: string[] = [];
  const add = (v: TallyVoucher) => { if (tallyBalanced(v)) vouchers.push(v); else skipped.push(`${v.type} ${v.number}`); };
  // Any gap between the party amount and the ledger split (rounding) goes to Round Off, so every voucher balances.
  const withRoundOff = (entries: TallyEntry[]): TallyEntry[] => {
    const current = entries.reduce((acc, e) => acc + (e.debit ? paise(e.amount) : -paise(e.amount)), 0);
    if (current === 0) return entries;
    return [...entries, { ledger: TALLY_LEDGERS.roundOff, amount: (Math.abs(current) / 100).toFixed(2), debit: current < 0 }];
  };

  const sales = (await db.query(
    `SELECT si.doc_number, si.doc_date::text AS doc_date, c.name AS party, si.taxable_value::text, si.cgst::text, si.sgst::text, si.igst::text, si.net_value::text
       FROM sales_invoice si JOIN customer c ON c.customer_id = si.customer_id
      WHERE si.company_id = $1 AND si.status = 'POSTED' AND si.doc_date BETWEEN $2 AND $3 ORDER BY si.doc_date, si.doc_number`,
    [companyId, from, to])).rows;
  for (const r of sales) {
    const credits: TallyEntry[] = [
      { ledger: TALLY_LEDGERS.sales, amount: r.taxable_value, debit: false },
      { ledger: TALLY_LEDGERS.cgst, amount: r.cgst, debit: false },
      { ledger: TALLY_LEDGERS.sgst, amount: r.sgst, debit: false },
      { ledger: TALLY_LEDGERS.igst, amount: r.igst, debit: false },
    ].filter((e) => paise(e.amount) !== 0);
    const entries = withRoundOff([{ ledger: r.party, amount: r.net_value, debit: true }, ...credits]);
    add({ type: "Sales", date: r.doc_date, number: r.doc_number, party: r.party, entries });
  }

  const salesReturns = (await db.query(
    `SELECT sr.doc_number, sr.doc_date::text AS doc_date, c.name AS party, sr.taxable_value::text, sr.cgst::text, sr.sgst::text, sr.igst::text, sr.net_value::text
       FROM sales_return sr JOIN customer c ON c.customer_id = sr.customer_id
      WHERE sr.company_id = $1 AND sr.doc_date BETWEEN $2 AND $3 ORDER BY sr.doc_date, sr.doc_number`,
    [companyId, from, to])).rows;
  for (const r of salesReturns) {
    const debits: TallyEntry[] = [
      { ledger: TALLY_LEDGERS.salesReturn, amount: r.taxable_value, debit: true },
      { ledger: TALLY_LEDGERS.cgst, amount: r.cgst, debit: true },
      { ledger: TALLY_LEDGERS.sgst, amount: r.sgst, debit: true },
      { ledger: TALLY_LEDGERS.igst, amount: r.igst, debit: true },
    ].filter((e) => paise(e.amount) !== 0);
    const entries = withRoundOff([{ ledger: r.party, amount: r.net_value, debit: false }, ...debits]);
    add({ type: "Sales Return", date: r.doc_date, number: r.doc_number, party: r.party, entries });
  }

  const purchases = (await db.query(
    `SELECT gr.doc_number, gr.doc_date::text AS doc_date, s.name AS party, gr.total_value::text
       FROM goods_receipt gr JOIN supplier s ON s.supplier_id = gr.supplier_id
      WHERE gr.company_id = $1 AND gr.doc_date BETWEEN $2 AND $3 ORDER BY gr.doc_date, gr.doc_number`,
    [companyId, from, to])).rows;
  for (const r of purchases) {
    // Purchase is recorded at the goods value; GST input is not split on the receipt, so it is not in this voucher.
    add({ type: "Purchase", date: r.doc_date, number: r.doc_number, party: r.party, entries: [
      { ledger: r.party, amount: r.total_value, debit: false },
      { ledger: TALLY_LEDGERS.purchase, amount: r.total_value, debit: true },
    ] });
  }

  const purchaseReturns = (await db.query(
    `SELECT pr.purchase_return_id, pr.returned_at::date::text AS doc_date, s.name AS party, pr.value_amount::text, pr.qty::text
       FROM purchase_return pr JOIN supplier s ON s.supplier_id = pr.supplier_id
      WHERE pr.company_id = $1 AND pr.returned_at::date BETWEEN $2 AND $3 ORDER BY pr.returned_at, pr.purchase_return_id`,
    [companyId, from, to])).rows;
  for (const r of purchaseReturns) {
    add({ type: "Purchase Return", date: r.doc_date, number: `PRET-${String(r.purchase_return_id).slice(0, 8)}`, party: r.party, entries: [
      { ledger: r.party, amount: r.value_amount, debit: true },
      { ledger: TALLY_LEDGERS.purchaseReturn, amount: r.value_amount, debit: false },
    ] });
  }

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ENVELOPE>
  <HEADER>
    <TALLYREQUEST>Import Data</TALLYREQUEST>
  </HEADER>
  <BODY>
    <IMPORTDATA>
      <REQUESTDESC>
        <REPORTNAME>Vouchers</REPORTNAME>
      </REQUESTDESC>
      <REQUESTDATA>
${vouchers.map(tallyVoucherXml).join("\n")}
      </REQUESTDATA>
    </IMPORTDATA>
  </BODY>
</ENVELOPE>
`;
  return { xml, vouchers: vouchers.length, skipped };
}

// Point 19: material variance against the BOM. Standard = BOM quantity per unit x job quantity (decision 9).
// A row is flagged when the actual consumption is more than 5% above the standard.
export const MATERIAL_VARIANCE_LIMIT_PCT = 5;
export function materialVariance(standard: number, actual: number): { variance_pct: number | null; flagged: boolean } {
  if (standard <= 0) return { variance_pct: null, flagged: actual > 0 };
  const pct = ((actual - standard) / standard) * 100;
  return { variance_pct: Math.round(pct * 100) / 100, flagged: pct > MATERIAL_VARIANCE_LIMIT_PCT };
}

function bodyObject(body: unknown): Record<string, unknown> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "VALIDATION", "request body must be a JSON object");
  }
  return body as Record<string, unknown>;
}

function requireQty(v: unknown, name: string, allowZero = false): string {
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v : "";
  const ok = QTY_PATTERN.test(s) && (allowZero ? true : Number(s) > 0);
  if (!ok) {
    throw new HttpError(400, "VALIDATION", allowZero
      ? `${name} must be a quantity of zero or more, with up to 3 decimals`
      : `${name} must be a positive quantity with up to 3 decimals`);
  }
  return s;
}

function requireUuid(v: unknown, name: string): string {
  if (typeof v !== "string" || !UUID_PATTERN.test(v)) throw new HttpError(400, "VALIDATION", `${name} must be an id`);
  return v;
}

/** Returns the warehouse's plant when it belongs to the company and has the expected kind. */
async function warehouseFor(db: PoolClient, company: string, id: string, kind: string, name: string): Promise<string> {
  const r = await db.query(`SELECT plant_id, kind, is_active FROM warehouse WHERE warehouse_id=$1 AND company_id=$2`, [id, company]);
  if (r.rowCount === 0) throw new HttpError(400, "REFERENCE", `${name} does not exist in this company`);
  if (!r.rows[0].is_active) throw new HttpError(400, "REFERENCE", `${name} is deactivated`);
  if (r.rows[0].kind !== kind) throw new HttpError(400, "VALIDATION", `${name} must be a ${kind} store`);
  return r.rows[0].plant_id as string;
}

async function requireSameCompany(db: PoolClient, table: string, pk: string, id: string, company: string, name: string): Promise<void> {
  const r = await db.query(`SELECT 1 FROM ${table} WHERE ${pk}=$1 AND company_id=$2`, [id, company]);
  if (r.rowCount === 0) throw new HttpError(400, "REFERENCE", `${name} does not exist in this company`);
}

const purchaseRoutes: { method: string; pattern: RegExp; handler: (ctx: Ctx, path: string) => Promise<Result> }[] = [
  {
    method: "POST",
    pattern: /^\/api\/v1\/inspections$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "INSPECTION.CREATE");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const type = b.inspection_type;
        if (typeof type !== "string" || !["INCOMING", "IN_PROCESS", "FINAL", "VENDOR", "CUSTOMER_RETURN"].includes(type)) {
          throw new HttpError(400, "VALIDATION", "inspection_type is not valid");
        }
        const plantId = requireUuid(b.plant_id, "plant_id");
        const itemId = requireUuid(b.item_id, "item_id");
        // Optional until goods-receipt documents exist: the server then generates the reference and marks it MANUAL.
        const sourceId = b.source_doc_id === undefined || b.source_doc_id === null || b.source_doc_id === ""
          ? null : requireUuid(b.source_doc_id, "source_doc_id");
        const inspected = requireQty(b.inspected_qty, "inspected_qty");
        const accepted = typeof b.accepted_qty === "undefined" ? "0" : requireQty(b.accepted_qty, "accepted_qty", true);
        const rejected = typeof b.rejected_qty === "undefined" ? "0" : requireQty(b.rejected_qty, "rejected_qty", true);
        await requireSameCompany(c, "plant", "plant_id", plantId, s.companyId, "plant_id");
        await requireSameCompany(c, "item", "item_id", itemId, s.companyId, "item_id");
        // R7 (accepted + rejected = inspected) is enforced by the table; a mismatch returns 400 BUSINESS_RULE.
        const row = (await c.query(
          `INSERT INTO inspection (company_id, plant_id, inspection_type, item_id, source_doc_type, source_doc_id,
                                   inspected_qty, accepted_qty, rejected_qty, inspected_by)
           VALUES ($1,$2,$3,$4,$5,COALESCE($6::uuid, gen_random_uuid()),$7,$8,$9,$10)
           RETURNING inspection_id, plant_id, item_id, inspected_qty::text, accepted_qty::text, rejected_qty::text`,
          [s.companyId, plantId, type, itemId, sourceId ? (typeof b.source_doc_type === "string" ? b.source_doc_type : "MATERIAL_INWARD") : "MANUAL", sourceId,
           inspected, accepted, rejected, s.userId],
        )).rows[0];
        return { status: 201, body: row };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/inspections\/[^/]+\/post-rejects$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "INSPECTION.POST");
      const inspectionId = requireUuid(path.split("/")[4], "inspection id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const raw = requireUuid(b.raw_warehouse_id, "raw_warehouse_id");
        const reject = requireUuid(b.reject_warehouse_id, "reject_warehouse_id");
        const insp = (await c.query(`SELECT plant_id FROM inspection WHERE inspection_id=$1 AND company_id=$2`, [inspectionId, s.companyId])).rows[0];
        if (!insp) throw new HttpError(404, "NOT_FOUND", "inspection not found");
        const rawPlant = await warehouseFor(c, s.companyId, raw, "RAW", "raw_warehouse_id");
        const rejectPlant = await warehouseFor(c, s.companyId, reject, "REJECTED", "reject_warehouse_id");
        if (rawPlant !== insp.plant_id || rejectPlant !== insp.plant_id) {
          throw new HttpError(400, "REFERENCE", "warehouses must belong to the inspection's plant");
        }
        try {
          const value = (await c.query(`SELECT post_inspection_rejects($1,$2,$3,$4)::text AS value`,
            [inspectionId, raw, reject, s.userId])).rows[0].value as string;
          return { status: 200, body: { inspection_id: inspectionId, rejected_value: value } };
        } catch (err) {
          if ((err as { code?: string }).code === "23505") {
            throw new HttpError(409, "ALREADY_POSTED", "this inspection has already been posted");
          }
          throw err;
        }
      });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/purchase-returns$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "PURCHASE_RETURN.VIEW");
      const rows = (await ctx.db.query(
        `SELECT pr.purchase_return_id, pr.supplier_id, pr.warehouse_id, pr.item_id, pr.qty::text, pr.unit_cost::text,
                pr.value_amount::text, pr.returned_at, pr.goods_receipt_id, g.doc_number AS receipt_number
           FROM purchase_return pr LEFT JOIN goods_receipt g ON g.goods_receipt_id = pr.goods_receipt_id
          WHERE pr.company_id=$1 ORDER BY pr.returned_at, pr.purchase_return_id`,
        [s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/purchase-returns$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PURCHASE_RETURN.CREATE");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const supplier = requireUuid(b.supplier_id, "supplier_id");
        const warehouse = requireUuid(b.warehouse_id, "warehouse_id");
        const item = requireUuid(b.item_id, "item_id");
        const qty = requireQty(b.qty, "qty");
        const receipt = requireUuid(b.goods_receipt_id, "goods_receipt_id");
        await requireSameCompany(c, "supplier", "supplier_id", supplier, s.companyId, "supplier_id");
        await requireSameCompany(c, "item", "item_id", item, s.companyId, "item_id");
        // Lock the receipt so two returns against it cannot both pass the quantity check.
        const rc = (await c.query(
          `SELECT supplier_id, doc_number FROM goods_receipt WHERE goods_receipt_id = $1 AND company_id = $2 FOR UPDATE`,
          [receipt, s.companyId],
        )).rows[0];
        if (!rc) throw new HttpError(404, "NOT_FOUND", "goods receipt not found in this company");
        if (rc.supplier_id !== supplier) {
          throw new HttpError(400, "BUSINESS_RULE", `receipt ${rc.doc_number} is from a different supplier`);
        }
        const reversed = (await c.query(`SELECT 1 FROM goods_receipt_reversal WHERE goods_receipt_id = $1`, [receipt])).rowCount;
        if (reversed) throw new HttpError(400, "BUSINESS_RULE", `receipt ${rc.doc_number} has been reversed, so nothing can be returned against it`);
        const left = (await c.query(
          `SELECT (SELECT COALESCE(SUM(qty), 0) FROM goods_receipt_line WHERE goods_receipt_id = $1 AND item_id = $2)
                - (SELECT COALESCE(SUM(qty), 0) FROM purchase_return WHERE goods_receipt_id = $1 AND item_id = $2) AS left_qty,
                  (SELECT COUNT(*) FROM goods_receipt_line WHERE goods_receipt_id = $1 AND item_id = $2) AS on_receipt`,
          [receipt, item],
        )).rows[0];
        if (Number(left.on_receipt) === 0) {
          throw new HttpError(400, "BUSINESS_RULE", `this item is not on receipt ${rc.doc_number}`);
        }
        const leftQty = left.left_qty as string;
        if (Number(qty) > Number(leftQty)) {
          throw new HttpError(400, "BUSINESS_RULE", `only ${leftQty} can still be returned from receipt ${rc.doc_number}`);
        }
        const plant = await warehouseFor(c, s.companyId, warehouse, "REJECTED", "warehouse_id");
        const id = (await c.query(
          `SELECT post_purchase_return($1,$2,$3,$4,$5,$6,$7)::text AS id`,
          [s.companyId, plant, supplier, warehouse, item, qty, s.userId],
        )).rows[0].id as string;
        await c.query(`UPDATE purchase_return SET goods_receipt_id = $1 WHERE purchase_return_id = $2`, [receipt, id]);
        // Read the row in a second statement: a row written inside the same statement is not visible to it.
        const row = (await c.query(
          `SELECT purchase_return_id, value_amount::text, unit_cost::text, qty::text FROM purchase_return WHERE purchase_return_id=$1`,
          [id],
        )).rows[0];
        return { status: 201, body: row };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/issues$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "STORE.ISSUE");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const raw = requireUuid(b.raw_warehouse_id, "raw_warehouse_id");
        const wip = requireUuid(b.wip_warehouse_id, "wip_warehouse_id");
        const item = requireUuid(b.item_id, "item_id");
        const qty = requireQty(b.qty, "qty");
        const job = (await c.query(`SELECT 1 FROM job_card WHERE job_card_id=$1 AND company_id=$2`, [jobId, s.companyId])).rowCount;
        if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
        const value = (await c.query(`SELECT post_shop_issue($1,$2,$3,$4,$5,$6)::text AS v`,
          [jobId, raw, wip, item, qty, s.userId])).rows[0].v as string;
        return { status: 201, body: { job_card_id: jobId, item_id: item, qty, issued_value: value } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/returns$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.RETURN");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const wip = requireUuid(b.wip_warehouse_id, "wip_warehouse_id");
        const raw = requireUuid(b.raw_warehouse_id, "raw_warehouse_id");
        const item = requireUuid(b.item_id, "item_id");
        const qty = requireQty(b.qty, "qty");
        const job = (await c.query(`SELECT 1 FROM job_card WHERE job_card_id=$1 AND company_id=$2`, [jobId, s.companyId])).rowCount;
        if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
        const value = (await c.query(`SELECT post_shop_return($1,$2,$3,$4,$5,$6)::text AS v`,
          [jobId, wip, raw, item, qty, s.userId])).rows[0].v as string;
        return { status: 201, body: { job_card_id: jobId, item_id: item, qty, returned_value: value } };
      });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/production-orders$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const rows = (await ctx.db.query(
        `SELECT po.production_order_id, po.doc_number, po.doc_date::text, po.plant_id, po.bom_version_id, po.status,
                i.code AS item_code, i.description AS item_description,
                po.planned_qty::text, po.produced_qty::text,
                po.source_type, po.due_date::text, so.doc_number AS sales_order_no, cu.name AS customer_name, rh.code AS route_code,
                (planned_qty - COALESCE((SELECT sum(jc.qty) FROM job_card jc WHERE jc.production_order_id = po.production_order_id), 0))::text AS unplanned_qty
           FROM production_order po JOIN item i ON i.item_id = po.item_id
           LEFT JOIN sales_order_line sol ON sol.sales_order_line_id = po.sales_order_line_id
           LEFT JOIN sales_order so ON so.sales_order_id = sol.sales_order_id
           LEFT JOIN customer cu ON cu.customer_id = so.customer_id
           LEFT JOIN route_header rh ON rh.route_id = po.route_id
          WHERE po.company_id = $1 ORDER BY po.doc_date DESC, po.doc_number DESC`, [s.companyId])).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/production-orders$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.PLAN");
      const b = bodyObject(ctx.body);
      const bomVersion = requireUuid(b.bom_version_id, "bom_version_id");
      const plant = requireUuid(b.plant_id, "plant_id");
      const qty = requireQty(b.qty, "qty");
      if (typeof b.doc_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.doc_date)) {
        throw new HttpError(400, "VALIDATION", "doc_date must be a date (YYYY-MM-DD)");
      }
      return idempotentWrite(ctx, s, path, async (c) => {
        const bv = (await c.query(
          `SELECT bv.status, bh.parent_item_id FROM bom_version bv JOIN bom_header bh USING (bom_id)
            WHERE bv.bom_version_id = $1 AND bh.company_id = $2`, [bomVersion, s.companyId])).rows[0];
        if (!bv) throw new HttpError(400, "REFERENCE", "BOM version does not exist in this company");
        if (bv.status !== "APPROVED") throw new HttpError(400, "BUSINESS_RULE", "a production order needs an approved BOM version");
        await requireSameCompany(c, "plant", "plant_id", plant, s.companyId, "plant");
        // Against a customer order line (must be this product, open, on an approved order) or for reserve stock.
        let salesLine: string | null = null;
        let scheduleId: string | null = null;
        let scheduleDue: string | null = null;
        if (b.schedule_id !== undefined && b.schedule_id !== null && b.schedule_id !== "") {
          scheduleId = requireUuid(b.schedule_id, "schedule_id");
          const slot = (await c.query(
            `SELECT sos.sales_order_line_id, sos.due_date::text AS due_date, sos.qty::text AS qty,
                    (SELECT COALESCE(sum(po.planned_qty), 0)::numeric(18,3)::text FROM production_order po
                      WHERE po.schedule_id = sos.schedule_id AND po.status <> 'CANCELLED') AS raised_qty
               FROM sales_order_schedule sos WHERE sos.schedule_id = $1 AND sos.company_id = $2 FOR UPDATE`,
            [scheduleId, s.companyId])).rows[0];
          if (!slot) throw new HttpError(400, "REFERENCE", "delivery schedule slot does not exist in this company");
          const remaining = Dec.parse(slot.qty as string).sub(Dec.parse(slot.raised_qty as string));
          if (Dec.parse(qty).cmp(remaining) > 0) throw new HttpError(400, "BUSINESS_RULE", `only ${remaining.toString()} units are left to raise for this delivery slot`);
          salesLine = slot.sales_order_line_id as string;
          scheduleDue = slot.due_date as string;
        } else if (b.sales_order_line_id !== undefined && b.sales_order_line_id !== null && b.sales_order_line_id !== "") {
          salesLine = requireUuid(b.sales_order_line_id, "sales_order_line_id");
          const line = (await c.query(
            `SELECT sol.item_id, so.status, sol.ordered_qty - sol.dispatched_qty - sol.cancelled_qty AS open_qty
               FROM sales_order_line sol JOIN sales_order so ON so.sales_order_id = sol.sales_order_id
              WHERE sol.sales_order_line_id = $1 AND so.company_id = $2`, [salesLine, s.companyId])).rows[0];
          if (!line) throw new HttpError(400, "REFERENCE", "sales order line does not exist in this company");
          if (line.item_id !== bv.parent_item_id) throw new HttpError(400, "BUSINESS_RULE", "the sales order line is for a different product than this bill of materials");
          if (line.status !== "APPROVED" && line.status !== "PARTIALLY_COMPLETED") throw new HttpError(400, "BUSINESS_RULE", `the sales order is ${line.status}; only approved orders can have production raised against them`);
          if (Number(line.open_qty) <= 0) throw new HttpError(400, "BUSINESS_RULE", "the sales order line has nothing left to deliver");
        }
        let routeId: string | null = null;
        if (b.route_id !== undefined && b.route_id !== null && b.route_id !== "") {
          routeId = requireUuid(b.route_id, "route_id");
          const rt = (await c.query(`SELECT item_id, is_active FROM route_header WHERE route_id = $1 AND company_id = $2`, [routeId, s.companyId])).rows[0];
          if (!rt) throw new HttpError(400, "REFERENCE", "route does not exist in this company");
          if (rt.item_id !== bv.parent_item_id) throw new HttpError(400, "BUSINESS_RULE", "the route is for a different product than this bill of materials");
          if (!rt.is_active) throw new HttpError(400, "BUSINESS_RULE", "this route is switched off");
        }
        let dueDate: string | null = null;
        if (b.due_date !== undefined && b.due_date !== null && b.due_date !== "") {
          if (typeof b.due_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.due_date)) throw new HttpError(400, "VALIDATION", "due_date must be a date (YYYY-MM-DD)");
          if (b.due_date < b.doc_date) throw new HttpError(400, "VALIDATION", "due date cannot be before the order date");
          dueDate = b.due_date;
        }
        const fy = (await c.query(
          `SELECT fy_id FROM financial_year WHERE company_id = $1 AND $2::date BETWEEN start_date AND end_date`,
          [s.companyId, b.doc_date])).rows[0];
        if (!fy) throw new HttpError(400, "VALIDATION", `no financial year covers ${b.doc_date}; add one in Masters`);
        if (scheduleDue && !dueDate) dueDate = scheduleDue;
        const docNo = (await c.query(`SELECT next_doc_number($1, $2, $3, 'PRD', NULL) AS n`, [s.companyId, plant, fy.fy_id])).rows[0].n as string;
        const id = (await c.query(
          `INSERT INTO production_order (company_id, plant_id, fy_id, doc_number, doc_date, item_id, bom_version_id, planned_qty, status, created_by,
                                         sales_order_line_id, source_type, due_date, route_id, schedule_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'SUBMITTED',$9,$10,$11,$12,$13,$14) RETURNING production_order_id`,
          [s.companyId, plant, fy.fy_id, docNo, b.doc_date, bv.parent_item_id, bomVersion, qty, s.userId,
           salesLine, salesLine ? "SALES" : "RESERVE", dueDate, routeId, scheduleId])).rows[0].production_order_id as string;
        return { status: 201, body: { production_order_id: id, doc_number: docNo, status: "SUBMITTED", source_type: salesLine ? "SALES" : "RESERVE", due_date: dueDate, schedule_id: scheduleId } };
      });
    },
  },
  {
    // Routes per finished product: ordered steps, each with a process, a plant, materials and an output item.
    method: "GET",
    pattern: /^\/api\/v1\/routes$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "BOM.VIEW");
      const rows = (await ctx.db.query(
        `SELECT rh.route_id, rh.code, rh.name, rh.is_active, i.code AS item_code, i.description AS item_description,
                (SELECT count(*)::int FROM route_step rs WHERE rs.route_id = rh.route_id) AS step_count
           FROM route_header rh JOIN item i ON i.item_id = rh.item_id
          WHERE rh.company_id = $1 ORDER BY i.code, rh.code`, [s.companyId])).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/service-items$/,
    handler: async (ctx) => {
      // Freight and packing charges are the service items in the item master; dispatch reads their current standard rate.
      const s = await requirePermission(ctx, "DISPATCH.VIEW");
      const rows = (await ctx.db.query(
        `SELECT i.item_id, i.code, i.description, i.standard_rate::text AS standard_rate
           FROM item i JOIN item_category c ON c.category_id = i.category_id
          WHERE i.company_id = $1 AND c.item_class = 'SERVICE' AND i.is_active ORDER BY i.code`,
        [s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/delivery-challans$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "DISPATCH.VIEW");
      const rows = (await ctx.db.query(
        `SELECT dc.delivery_challan_id, dc.doc_number, dc.doc_date::text, dc.packages_count, dc.package_type,
                dc.freight_amount::text AS freight_amount, so.doc_number AS sales_order_no, c.code AS customer_code, c.name AS customer_name,
                (SELECT si.doc_number FROM sales_invoice si WHERE si.delivery_challan_id = dc.delivery_challan_id) AS invoice_number,
                (SELECT si.sales_invoice_id FROM sales_invoice si WHERE si.delivery_challan_id = dc.delivery_challan_id) AS sales_invoice_id
           FROM delivery_challan dc
           JOIN sales_order so ON so.sales_order_id = dc.sales_order_id
           JOIN customer c ON c.customer_id = so.customer_id
          WHERE dc.company_id = $1 ORDER BY dc.doc_date DESC, dc.doc_number DESC LIMIT 200`,
        [s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/routes\/[0-9a-fA-F-]{36}$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "BOM.VIEW");
      const detail = await readRoute(ctx.db, s.companyId, path.split("/")[4]);
      if (!detail) throw new HttpError(404, "NOT_FOUND", "route not found");
      return { status: 200, body: detail };
    },
  },
  {
    // Planning check: for each step, the materials it needs for this quantity, what is free in that step's plant,
    // and how much live work that plant already has. Shortages are warnings; the planner can still raise the order.
    method: "GET",
    pattern: /^\/api\/v1\/routes\/[0-9a-fA-F-]{36}\/check\/[0-9.]+$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const parts = path.split("/");
      const qty = requireQty(parts[6], "quantity");
      const detail = await readRoute(ctx.db, s.companyId, parts[4]);
      if (!detail) throw new HttpError(404, "NOT_FOUND", "route not found");
      const steps = [];
      let shortCount = 0;
      for (const st of detail.steps) {
        const live = (await ctx.db.query(
          `SELECT count(*)::int AS n FROM production_order WHERE company_id = $1 AND plant_id = $2 AND status IN ('APPROVED','PARTIALLY_COMPLETED')`,
          [s.companyId, st.plant_id])).rows[0].n as number;
        const inputs = [];
        for (const inp of st.inputs) {
          const required = (Number(inp.qty_per_unit) * Number(qty)).toFixed(3);
          const stock = (await ctx.db.query(
            `SELECT COALESCE(sum(sb.on_hand_qty - sb.reserved_qty), 0)::text AS q
               FROM stock_balance sb JOIN warehouse w ON w.warehouse_id = sb.warehouse_id
              WHERE sb.company_id = $1 AND sb.plant_id = $2 AND sb.item_id = $3 AND w.kind = 'RAW'`,
            [s.companyId, st.plant_id, inp.component_item_id])).rows[0].q as string;
          const pending = (await ctx.db.query(
            `SELECT COALESCE(sum(jcm.required_qty - jcm.issued_qty), 0)::text AS q
               FROM job_card_material jcm
               JOIN job_card jc ON jc.job_card_id = jcm.job_card_id
               JOIN production_order po ON po.production_order_id = jc.production_order_id
              WHERE po.company_id = $1 AND jc.plant_id = $2 AND jcm.component_item_id = $3
                AND po.status IN ('APPROVED','PARTIALLY_COMPLETED') AND jc.status IN ('DRAFT','RELEASED','IN_PROGRESS')`,
            [s.companyId, st.plant_id, inp.component_item_id])).rows[0].q as string;
          const available = (Number(stock) - Number(pending)).toFixed(3);
          const short = Number(required) > Number(available);
          if (short) shortCount += 1;
          inputs.push({ component_code: inp.component_code, uom_id: inp.uom_id, required, available, short });
        }
        steps.push({ step_no: st.step_no, operation_code: st.operation_code, operation_name: st.operation_name,
                     plant_code: st.plant_code, output_item_code: st.output_item_code, live_orders: live, inputs });
      }
      return { status: 200, body: { route_id: detail.route_id, code: detail.code, name: detail.name, qty, short_count: shortCount, steps,
                                    note: "Each step is checked for the full quantity, with no yield allowance. Shortages are warnings only." } };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/routes$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "BOM.CREATE");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const item = requireUuid(b.item_id, "item_id");
        const code = typeof b.code === "string" ? b.code.trim() : "";
        const name = typeof b.name === "string" ? b.name.trim() : "";
        if (!code || !name) throw new HttpError(400, "VALIDATION", "route code and name are required");
        const steps = Array.isArray(b.steps) ? b.steps : [];
        if (steps.length === 0) throw new HttpError(400, "VALIDATION", "a route needs at least one step");
        await requireSameCompany(c, "item", "item_id", item, s.companyId, "item");
        const routeId = (await c.query(
          `INSERT INTO route_header (company_id, item_id, code, name, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING route_id`,
          [s.companyId, item, code, name, s.userId])).rows[0].route_id as string;
        for (let i = 0; i < steps.length; i++) {
          const st = (steps[i] ?? {}) as Record<string, unknown>;
          const op = requireUuid(st.operation_id, `steps[${i + 1}].operation_id`);
          const plant = requireUuid(st.plant_id, `steps[${i + 1}].plant_id`);
          await requireSameCompany(c, "operation", "operation_id", op, s.companyId, "process");
          await requireSameCompany(c, "plant", "plant_id", plant, s.companyId, "plant");
          let output: string | null = null;
          if (st.output_item_id) {
            output = requireUuid(st.output_item_id, `steps[${i + 1}].output_item_id`);
            await requireSameCompany(c, "item", "item_id", output, s.companyId, "output item");
          }
          const stepId = (await c.query(
            `INSERT INTO route_step (route_id, step_no, operation_id, plant_id, output_item_id) VALUES ($1,$2,$3,$4,$5) RETURNING route_step_id`,
            [routeId, i + 1, op, plant, output])).rows[0].route_step_id as string;
          const inputs = Array.isArray(st.inputs) ? st.inputs : [];
          const seen = new Set<string>();
          for (let j = 0; j < inputs.length; j++) {
            const inp = (inputs[j] ?? {}) as Record<string, unknown>;
            const comp = requireUuid(inp.component_item_id, `steps[${i + 1}].inputs[${j + 1}].component_item_id`);
            if (seen.has(comp)) throw new HttpError(400, "VALIDATION", `step ${i + 1} lists the same material twice`);
            seen.add(comp);
            const qty = requireQty(inp.qty_per_unit, `steps[${i + 1}] quantity per unit`);
            await requireSameCompany(c, "item", "item_id", comp, s.companyId, "material");
            const uom = (await c.query(`SELECT base_uom_id FROM item WHERE item_id = $1`, [comp])).rows[0].base_uom_id as string;
            await c.query(
              `INSERT INTO route_step_input (route_step_id, component_item_id, uom_id, qty_per_unit) VALUES ($1,$2,$3,$4)`,
              [stepId, comp, uom, qty]);
          }
        }
        return { status: 201, body: await readRoute(c, s.companyId, routeId) };
      });
    },
  },
  {
    method: "PUT",
    pattern: /^\/api\/v1\/routes\/[0-9a-fA-F-]{36}\/active$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "BOM.EDIT");
      const id = requireUuid(path.split("/")[4], "route id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        if (typeof b.is_active !== "boolean") throw new HttpError(400, "VALIDATION", "is_active must be true or false");
        const r = await c.query(`UPDATE route_header SET is_active = $3 WHERE route_id = $1 AND company_id = $2 RETURNING route_id`, [id, s.companyId, b.is_active]);
        if (r.rowCount === 0) throw new HttpError(404, "NOT_FOUND", "route not found");
        return { status: 200, body: { route_id: id, is_active: b.is_active } };
      });
    },
  },
  {
    // Order-first planning: each open customer order line with what is allocated, in production and still to produce.
    // Then the reserve, which comes only after the customer orders.
    method: "GET",
    pattern: /^\/api\/v1\/order-planning$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const plants = await plantsAllowed(ctx.db, s);
      const queue = (await ctx.db.query(
        `SELECT sol.sales_order_line_id, so.doc_number AS sales_order_no, so.doc_date::text AS order_date, so.customer_po_no,
                cu.name AS customer, p.code AS plant_code, i.code AS item_code, i.description AS item_description,
                sol.ordered_qty::text, sol.dispatched_qty::text, sol.allocated_qty::text,
                (sol.ordered_qty - sol.dispatched_qty - sol.cancelled_qty)::text AS open_qty,
                COALESCE((SELECT sum(po.planned_qty - po.produced_qty) FROM production_order po
                           WHERE po.sales_order_line_id = sol.sales_order_line_id AND po.status IN ('APPROVED','PARTIALLY_COMPLETED')), 0)::text AS in_production_qty,
                (SELECT COALESCE(sum(sb.on_hand_qty - sb.reserved_qty), 0) FROM stock_balance sb JOIN warehouse w ON w.warehouse_id = sb.warehouse_id
                  WHERE sb.company_id = $1 AND sb.plant_id = so.plant_id AND sb.item_id = sol.item_id AND w.kind = 'FINISHED')::text AS free_stock_qty,
                (SELECT COALESCE(sum(sol2.allocated_qty), 0) FROM sales_order_line sol2 JOIN sales_order so2 ON so2.sales_order_id = sol2.sales_order_id
                  WHERE so2.company_id = $1 AND so2.plant_id = so.plant_id AND sol2.item_id = sol.item_id)::text AS allocated_in_plant_qty
           FROM sales_order_line sol
           JOIN sales_order so ON so.sales_order_id = sol.sales_order_id
           JOIN customer cu ON cu.customer_id = so.customer_id
           JOIN plant p ON p.plant_id = so.plant_id
           JOIN item i ON i.item_id = sol.item_id
          WHERE so.company_id = $1 AND so.status IN ('APPROVED','PARTIALLY_COMPLETED')
            AND sol.ordered_qty - sol.dispatched_qty - sol.cancelled_qty > 0
            AND ($2::uuid[] IS NULL OR so.plant_id = ANY($2::uuid[]))
          ORDER BY so.doc_date, so.doc_number, sol.line_no`,
        [s.companyId, plants])).rows;
      // Delivery schedule slots of these lines, so the planner can raise a production order against one slot.
      const slotRows = (await ctx.db.query(
        `SELECT sos.sales_order_line_id, sos.schedule_id, sos.seq_no, sos.due_date::text AS due_date, sos.qty::text AS qty,
                (SELECT COALESCE(sum(po.planned_qty), 0)::text FROM production_order po
                  WHERE po.schedule_id = sos.schedule_id AND po.status <> 'CANCELLED') AS raised_qty
           FROM sales_order_schedule sos
          WHERE sos.company_id = $1 AND sos.sales_order_line_id = ANY($2::uuid[])
          ORDER BY sos.sales_order_line_id, sos.seq_no`,
        [s.companyId, queue.map((q) => q.sales_order_line_id)])).rows;
      const queueWithSlots = queue.map((q) => ({ ...q, slots: slotRows.filter((x) => x.sales_order_line_id === q.sales_order_line_id) }));
      const reserve = (await ctx.db.query(
        `WITH products AS (
           SELECT DISTINCT bh.parent_item_id AS item_id FROM bom_header bh JOIN bom_version bv USING (bom_id)
            WHERE bh.company_id = $1 AND bv.status = 'APPROVED')
         SELECT i.code AS item_code, i.description AS item_description, COALESCE(rt.target_qty, 0)::text AS reserve_target,
                ((SELECT COALESCE(sum(sb.on_hand_qty - sb.reserved_qty), 0) FROM stock_balance sb JOIN warehouse w ON w.warehouse_id = sb.warehouse_id
                   WHERE sb.company_id = $1 AND sb.item_id = i.item_id AND w.kind = 'FINISHED'
                     AND ($2::uuid[] IS NULL OR sb.plant_id = ANY($2::uuid[])))
                 - (SELECT COALESCE(sum(sol.allocated_qty), 0) FROM sales_order_line sol JOIN sales_order so ON so.sales_order_id = sol.sales_order_id
                     WHERE so.company_id = $1 AND sol.item_id = i.item_id AND ($2::uuid[] IS NULL OR so.plant_id = ANY($2::uuid[]))))::text AS free_unallocated_qty,
                COALESCE((SELECT sum(po.planned_qty - po.produced_qty) FROM production_order po
                           WHERE po.company_id = $1 AND po.item_id = i.item_id AND po.source_type = 'RESERVE'
                             AND po.status IN ('APPROVED','PARTIALLY_COMPLETED') AND ($2::uuid[] IS NULL OR po.plant_id = ANY($2::uuid[]))), 0)::text AS in_production_reserve_qty
           FROM products pr JOIN item i ON i.item_id = pr.item_id
           LEFT JOIN production_reserve_target rt ON rt.item_id = i.item_id AND rt.company_id = $1
          ORDER BY i.code`,
        [s.companyId, plants])).rows;
      return { status: 200, body: { queue: queueWithSlots, reserve } };
    },
  },
  {
    // The planner allocates free finished stock to one customer order line. Allocated stock is held for that line.
    method: "POST",
    pattern: /^\/api\/v1\/sales-order-lines\/[0-9a-fA-F-]{36}\/allocate$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.PLAN");
      const id = requireUuid(path.split("/")[4], "sales order line id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const qty = requireQty(b.qty, "qty");
        const line = (await c.query(
          `SELECT sol.item_id, sol.ordered_qty, sol.dispatched_qty, sol.cancelled_qty, sol.allocated_qty, so.plant_id, so.status, i.code AS item_code
             FROM sales_order_line sol JOIN sales_order so ON so.sales_order_id = sol.sales_order_id JOIN item i ON i.item_id = sol.item_id
            WHERE sol.sales_order_line_id = $1 AND so.company_id = $2 FOR UPDATE OF sol`, [id, s.companyId])).rows[0];
        if (!line) throw new HttpError(404, "NOT_FOUND", "order line not found");
        if (line.status !== "APPROVED" && line.status !== "PARTIALLY_COMPLETED") {
          throw new HttpError(400, "BUSINESS_RULE", `only lines on approved orders can be allocated (this order is ${line.status})`);
        }
        const open = Dec.parse(line.ordered_qty as string).sub(Dec.parse(line.dispatched_qty as string)).sub(Dec.parse(line.cancelled_qty as string));
        const allocated = Dec.parse(line.allocated_qty as string);
        const canAddToLine = open.sub(allocated);
        if (Dec.parse(qty).cmp(canAddToLine) > 0) throw new HttpError(400, "BUSINESS_RULE", `only ${canAddToLine.toString()} more can be allocated on this line`);
        const freeStock = (await c.query(
          `SELECT COALESCE(sum(sb.on_hand_qty - sb.reserved_qty), 0)::text AS q
             FROM stock_balance sb JOIN warehouse w ON w.warehouse_id = sb.warehouse_id
            WHERE sb.company_id = $1 AND sb.plant_id = $2 AND sb.item_id = $3 AND w.kind = 'FINISHED'`,
          [s.companyId, line.plant_id, line.item_id])).rows[0].q as string;
        const allAllocated = (await c.query(
          `SELECT COALESCE(sum(sol2.allocated_qty), 0)::text AS q
             FROM sales_order_line sol2 JOIN sales_order so2 ON so2.sales_order_id = sol2.sales_order_id
            WHERE so2.company_id = $1 AND so2.plant_id = $2 AND sol2.item_id = $3`,
          [s.companyId, line.plant_id, line.item_id])).rows[0].q as string;
        const unallocated = Dec.parse(freeStock).sub(Dec.parse(allAllocated));
        if (Dec.parse(qty).cmp(unallocated) > 0) {
          throw new HttpError(400, "BUSINESS_RULE", `only ${unallocated.toString()} of ${line.item_code} is free and not allocated in this plant`);
        }
        await c.query(`UPDATE sales_order_line SET allocated_qty = allocated_qty + $2 WHERE sales_order_line_id = $1`, [id, qty]);
        return { status: 200, body: { sales_order_line_id: id, allocated_qty: allocated.add(Dec.parse(qty)).toString() } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/sales-order-lines\/[0-9a-fA-F-]{36}\/release$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.PLAN");
      const id = requireUuid(path.split("/")[4], "sales order line id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const qty = requireQty(b.qty, "qty");
        const line = (await c.query(
          `SELECT sol.allocated_qty::text AS allocated_qty FROM sales_order_line sol JOIN sales_order so ON so.sales_order_id = sol.sales_order_id
            WHERE sol.sales_order_line_id = $1 AND so.company_id = $2 FOR UPDATE OF sol`, [id, s.companyId])).rows[0];
        if (!line) throw new HttpError(404, "NOT_FOUND", "order line not found");
        if (Dec.parse(qty).cmp(Dec.parse(line.allocated_qty as string)) > 0) {
          throw new HttpError(400, "BUSINESS_RULE", `only ${line.allocated_qty} is allocated on this line`);
        }
        await c.query(`UPDATE sales_order_line SET allocated_qty = allocated_qty - $2 WHERE sales_order_line_id = $1`, [id, qty]);
        return { status: 200, body: { sales_order_line_id: id, released: qty } };
      });
    },
  },
  {
    // Delivery challan for printing (challan and packing list). Shows quantities and parties, never cost.
    method: "GET",
    pattern: /^\/api\/v1\/delivery-challans\/[0-9a-fA-F-]{36}$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "DISPATCH.VIEW");
      const id = requireUuid(path.split("/")[4], "delivery challan id");
      const plants = await plantsAllowed(ctx.db, s);
      const head = (await ctx.db.query(
        `SELECT dc.delivery_challan_id, dc.doc_number, dc.doc_date::text, dc.plant_id, so.doc_number AS sales_order_no,
                dc.packages_count, dc.package_type, dc.freight_amount::text AS freight_amount, dc.packing_amount::text AS packing_amount,
                co.name AS company_name, co.gstin AS company_gstin,
                p.code AS plant_code, p.name AS plant_name, p.address AS plant_address, p.state_code AS plant_state,
                c.name AS customer_name, c.gstin AS customer_gstin, c.state_code AS customer_state
           FROM delivery_challan dc
           JOIN sales_order so ON so.sales_order_id = dc.sales_order_id
           JOIN company co ON co.company_id = dc.company_id
           JOIN plant p ON p.plant_id = dc.plant_id
           JOIN customer c ON c.customer_id = dc.customer_id
          WHERE dc.delivery_challan_id = $1 AND dc.company_id = $2`,
        [id, s.companyId])).rows[0];
      if (!head || (plants !== null && !plants.includes(head.plant_id))) {
        throw new HttpError(404, "NOT_FOUND", "delivery challan not found");
      }
      const lines = (await ctx.db.query(
        `SELECT dcl.line_no, i.code AS item_code, i.description AS item_description, i.hsn_code, u.code AS uom, dcl.qty::text, dcl.lot_no
           FROM delivery_challan_line dcl
           JOIN item i ON i.item_id = dcl.item_id
           JOIN uom u ON u.uom_id = i.base_uom_id
          WHERE dcl.delivery_challan_id = $1
          ORDER BY dcl.line_no`,
        [id])).rows;
      return { status: 200, body: { ...head, lines } };
    },
  },
  {
    // Release quantity on a blanket order line: adds to the line, which then follows the normal path.
    method: "POST",
    pattern: /^\/api\/v1\/sales-order-lines\/[0-9a-fA-F-]{36}\/releases$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "SALES_ORDER.CREATE");
      const id = requireUuid(path.split("/")[4], "sales order line id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const qty = requireQty(b.qty, "qty");
        const line = (await c.query(
          `SELECT so.order_type, so.status, sol.ordered_qty::text AS ordered
             FROM sales_order_line sol JOIN sales_order so ON so.sales_order_id = sol.sales_order_id
            WHERE sol.sales_order_line_id = $1 AND so.company_id = $2 FOR UPDATE OF sol`, [id, s.companyId])).rows[0];
        if (!line) throw new HttpError(404, "NOT_FOUND", "order line not found");
        if (line.order_type !== "BLANKET") throw new HttpError(400, "BUSINESS_RULE", "only lines on a blanket order can be released");
        if (line.status !== "APPROVED" && line.status !== "PARTIALLY_COMPLETED") throw new HttpError(400, "BUSINESS_RULE", `the order is ${line.status}; it cannot be released`);
        await c.query(
          `INSERT INTO sales_order_release (company_id, sales_order_line_id, qty, released_by) VALUES ($1,$2,$3,$4)`,
          [s.companyId, id, qty, s.userId]);
        await c.query(`UPDATE sales_order_line SET ordered_qty = ordered_qty + $2 WHERE sales_order_line_id = $1`, [id, qty]);
        return { status: 201, body: { sales_order_line_id: id, released: qty, ordered_qty: (Dec.parse(line.ordered as string).add(Dec.parse(qty))).toString() } };
      });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/sales-order-lines\/[0-9a-fA-F-]{36}\/releases$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "SALES_ORDER.VIEW");
      const id = requireUuid(path.split("/")[4], "sales order line id");
      const rows = (await ctx.db.query(
        `SELECT r.release_id, r.qty::text, r.released_on::text AS released_on
           FROM sales_order_release r JOIN sales_order_line sol ON sol.sales_order_line_id = r.sales_order_line_id
           JOIN sales_order so ON so.sales_order_id = sol.sales_order_id
          WHERE r.sales_order_line_id = $1 AND so.company_id = $2
          ORDER BY r.created_at`, [id, s.companyId])).rows;
      return { status: 200, body: { sales_order_line_id: id, releases: rows } };
    },
  },
  {
    // Delivery schedule for a customer order line: dated slots that add up to the line quantity.
    method: "GET",
    pattern: /^\/api\/v1\/sales-order-lines\/[0-9a-fA-F-]{36}\/schedule$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "SALES_ORDER.VIEW");
      const id = requireUuid(path.split("/")[4], "sales order line id");
      const slots = (await ctx.db.query(
        `SELECT sos.schedule_id, sos.seq_no, sos.due_date::text AS due_date, sos.qty::text AS qty,
                (SELECT COALESCE(sum(po.planned_qty), 0)::numeric(18,3)::text FROM production_order po
                  WHERE po.schedule_id = sos.schedule_id AND po.status <> 'CANCELLED') AS raised_qty
           FROM sales_order_schedule sos JOIN sales_order_line sol ON sol.sales_order_line_id = sos.sales_order_line_id
           JOIN sales_order so ON so.sales_order_id = sol.sales_order_id
          WHERE sos.sales_order_line_id = $1 AND so.company_id = $2
          ORDER BY sos.seq_no`, [id, s.companyId])).rows;
      const open = (await ctx.db.query(
        `SELECT (sol.ordered_qty - sol.cancelled_qty)::numeric(18,3)::text AS open_qty
           FROM sales_order_line sol JOIN sales_order so ON so.sales_order_id = sol.sales_order_id
          WHERE sol.sales_order_line_id = $1 AND so.company_id = $2`, [id, s.companyId])).rows[0];
      return { status: 200, body: { sales_order_line_id: id, open_qty: open?.open_qty ?? "0", slots } };
    },
  },
  {
    // Replace the schedule of a line. Slots must add up to the open quantity and have increasing dates.
    // Refused once a production order has been raised against the schedule.
    method: "PUT",
    pattern: /^\/api\/v1\/sales-order-lines\/[0-9a-fA-F-]{36}\/schedule$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "SALES_ORDER.CREATE");
      const id = requireUuid(path.split("/")[4], "sales order line id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        if (!Array.isArray(b.slots) || b.slots.length === 0) throw new HttpError(400, "VALIDATION", "give at least one delivery slot");
        const line = (await c.query(
          `SELECT sol.ordered_qty::text AS ordered, sol.cancelled_qty::text AS cancelled, sol.dispatched_qty::text AS dispatched, so.status
             FROM sales_order_line sol JOIN sales_order so ON so.sales_order_id = sol.sales_order_id
            WHERE sol.sales_order_line_id = $1 AND so.company_id = $2 FOR UPDATE OF sol`, [id, s.companyId])).rows[0];
        if (!line) throw new HttpError(404, "NOT_FOUND", "order line not found");
        if (line.status !== "APPROVED" && line.status !== "PARTIALLY_COMPLETED") throw new HttpError(400, "BUSINESS_RULE", `the order is ${line.status}; its schedule cannot change`);
        const raised = (await c.query(
          `SELECT count(*)::int AS n FROM production_order po JOIN sales_order_schedule sos ON sos.schedule_id = po.schedule_id
            WHERE sos.sales_order_line_id = $1 AND po.status <> 'CANCELLED'`, [id])).rows[0].n as number;
        if (raised > 0) throw new HttpError(400, "BUSINESS_RULE", "production has already been raised against this schedule; change it through the planner");
        let total = Dec.zero(3);
        let lastDate = "";
        const rows: { due: string; qty: string }[] = [];
        for (const [i, slotRaw] of (b.slots as unknown[]).entries()) {
          const slot = bodyObject(slotRaw);
          if (typeof slot.due_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(slot.due_date)) throw new HttpError(400, "VALIDATION", `slot ${i + 1}: due_date must be a date (YYYY-MM-DD)`);
          if (slot.due_date <= lastDate) throw new HttpError(400, "VALIDATION", `slot ${i + 1}: dates must go forward`);
          const q = requireQty(slot.qty, `slot ${i + 1} qty`);
          total = total.add(Dec.parse(q));
          rows.push({ due: slot.due_date, qty: q });
          lastDate = slot.due_date;
        }
        const openQty = Dec.parse(line.ordered as string).sub(Dec.parse(line.cancelled as string));
        if (total.cmp(openQty) !== 0) throw new HttpError(400, "VALIDATION", `the slots add up to ${total.toString()} but the line has ${openQty.toString()} to deliver`);
        await c.query(`DELETE FROM sales_order_schedule WHERE sales_order_line_id = $1`, [id]);
        for (const [i, r] of rows.entries()) {
          await c.query(
            `INSERT INTO sales_order_schedule (company_id, sales_order_line_id, seq_no, due_date, qty) VALUES ($1,$2,$3,$4,$5)`,
            [s.companyId, id, i + 1, r.due, r.qty]);
        }
        return { status: 200, body: { sales_order_line_id: id, slots: rows.length, total: total.toString() } };
      });
    },
  },
  {
    // Items by category class, for the item pickers: finished goods (sales lines, BOM parent) and
    // components (BOM lines). Sales clerks and BOM users can read these lists.
    method: "GET",
    pattern: /^\/api\/v1\/items\/finished$/,
    handler: (ctx) => listItemsByClass(ctx, ["FINISHED"]),
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/items\/components$/,
    handler: (ctx) => listItemsByClass(ctx, ["RAW", "SEMI_FINISHED", "PACKING", "CONSUMABLE"]),
  },
  {
    // Material request on a job card: the planner asks for material; it goes through the approval matrix.
    method: "POST",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/material-requests$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.PLAN");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        // Point 14: several items can be asked for in one request (lines), or one item (item_id, qty).
        const rawLines: unknown[] = Array.isArray(b.lines) ? b.lines : [{ item_id: b.item_id, qty: b.qty, reason: b.reason }];
        if (rawLines.length === 0) throw new HttpError(400, "VALIDATION", "lines must have at least one item");
        if (rawLines.length > 50) throw new HttpError(400, "VALIDATION", "at most 50 lines in one request");
        const job = (await c.query(
          `SELECT plant_id, fy_id, status FROM job_card WHERE job_card_id = $1 AND company_id = $2 FOR UPDATE`, [jobId, s.companyId])).rows[0];
        if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
        if (job.status === "CLOSED" || job.status === "CANCELLED") throw new HttpError(400, "BUSINESS_RULE", `the job is ${job.status}; material cannot be requested`);
        const made: { request_id: string; doc_number: string; item_id: string; qty: string }[] = [];
        for (const [idx, raw] of rawLines.entries()) {
          const ln = bodyObject(raw);
          const item = requireUuid(ln.item_id, `lines[${idx + 1}].item_id`);
          const qty = requireQty(ln.qty, `lines[${idx + 1}].qty`);
          const reason = typeof ln.reason === "string" ? ln.reason.trim() : "";
          const mat = (await c.query(
            `SELECT required_qty::numeric AS required, issued_qty::numeric AS issued FROM job_card_material WHERE job_card_id = $1 AND component_item_id = $2`,
            [jobId, item])).rows[0];
          if (!mat) throw new HttpError(400, "BUSINESS_RULE", `line ${idx + 1}: this item is not a material on the job`);
          // Counts requests made earlier in this same batch, because they are inserted in this transaction.
          const open = (await c.query(
            `SELECT COALESCE(SUM(qty - issued_qty), 0)::numeric AS open FROM material_request
              WHERE job_card_id = $1 AND item_id = $2 AND status IN ('REQUESTED','APPROVED')`, [jobId, item])).rows[0].open as string;
          const left = Dec.parse(String(mat.required)).sub(Dec.parse(String(mat.issued))).sub(Dec.parse(String(open)));
          if (Dec.parse(qty).cmp(left) > 0) {
            throw new HttpError(400, "BUSINESS_RULE", `line ${idx + 1}: only ${left.toString()} more can be requested for this item on this job`);
          }
          const docNo = (await c.query(`SELECT next_doc_number($1, $2, $3, 'MR', 'MR') AS n`, [s.companyId, job.plant_id, job.fy_id])).rows[0].n as string;
          const id = (await c.query(
            `INSERT INTO material_request (company_id, plant_id, fy_id, job_card_id, item_id, doc_number, qty, reason, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING request_id`,
            [s.companyId, job.plant_id, job.fy_id, jobId, item, docNo, qty, reason || null, s.userId])).rows[0].request_id as string;
          made.push({ request_id: id, doc_number: docNo, item_id: item, qty });
        }
        if (!Array.isArray(b.lines)) {
          const m = made[0];
          return { status: 201, body: { request_id: m.request_id, doc_number: m.doc_number, status: "REQUESTED", qty: m.qty } };
        }
        return { status: 201, body: { requests: made, status: "REQUESTED" } };
      });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/material-requests$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      const rows = (await ctx.db.query(
        `SELECT q.request_id, q.doc_number, q.item_id, i.code AS item_code, i.description AS item_description,
                q.qty::text, q.issued_qty::text, (q.qty - q.issued_qty)::text AS outstanding_qty, q.status, q.reason
           FROM material_request q JOIN item i ON i.item_id = q.item_id
          WHERE q.job_card_id = $1 AND q.company_id = $2 ORDER BY q.doc_number`, [jobId, s.companyId])).rows;
      return { status: 200, body: rows };
    },
  },
  {
    // Material requests for the store: every request, with its job, item and what is still to issue.
    method: "GET",
    pattern: /^\/api\/v1\/material-requests$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const rows = (await ctx.db.query(
        `SELECT q.request_id, q.doc_number, q.status, q.qty::text, q.issued_qty::text, (q.qty - q.issued_qty)::text AS outstanding_qty,
                q.job_card_id, j.doc_number AS job_doc, po.doc_number AS production_order, q.item_id, i.code AS item_code,
                i.description AS item_description, p.code AS plant_code, q.created_at::date::text AS requested_on
           FROM material_request q
           JOIN job_card j ON j.job_card_id = q.job_card_id
           LEFT JOIN production_order po ON po.production_order_id = j.production_order_id
           JOIN item i ON i.item_id = q.item_id
           JOIN plant p ON p.plant_id = q.plant_id
          WHERE q.company_id = $1 ORDER BY q.created_at DESC, q.doc_number`, [s.companyId])).rows;
      return { status: 200, body: rows };
    },
  },
  ...(["approve", "reject"] as const).map((action) => ({
    method: "POST",
    pattern: new RegExp(`^/api/v1/material-requests/[0-9a-fA-F-]{36}/${action}$`),
    handler: async (ctx: Ctx, path: string): Promise<Result> => {
      const s = await requirePermission(ctx, "PRODUCTION.PLAN");
      const id = requireUuid(path.split("/")[4], "material request id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const row = (await c.query(
          `SELECT status, created_by FROM material_request WHERE request_id = $1 AND company_id = $2 FOR UPDATE`, [id, s.companyId])).rows[0];
        if (!row) throw new HttpError(404, "NOT_FOUND", "material request not found");
        if (row.status !== "REQUESTED") throw new HttpError(400, "BUSINESS_RULE", `this request is ${row.status}; only a requested item can be ${action === "approve" ? "approved" : "rejected"}`);
        if (row.created_by === s.userId) throw new HttpError(400, "SAME_USER_APPROVAL", "the person who asked for this material cannot approve it");
        if (action === "approve") {
          const gate = await approvalGate(c, s, "MATERIAL_REQUEST", id);
          if (gate && !gate.final) return { status: 200, body: await awaitingBody(c, "MATERIAL_REQUEST", id, gate) };
        }
        const reason = action === "reject" ? (typeof (ctx.body as Json)?.reason === "string" ? String((ctx.body as Json).reason).trim() : "") : null;
        if (action === "reject" && !reason) throw new HttpError(400, "VALIDATION", "give a reason for rejecting this request");
        const status = action === "approve" ? "APPROVED" : "REJECTED";
        await c.query(
          `UPDATE material_request SET status = $2, decided_by = $3, decided_at = now(), reason = COALESCE($4, reason) WHERE request_id = $1`,
          [id, status, s.userId, reason]);
        return { status: 200, body: { request_id: id, status } };
      });
    },
  })),
  {
    // Store issue: stores issue approved material to the shop floor, against the request.
    method: "POST",
    pattern: /^\/api\/v1\/material-requests\/[0-9a-fA-F-]{36}\/issue$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "STORE.ISSUE");
      const id = requireUuid(path.split("/")[4], "material request id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const raw = requireUuid(b.raw_warehouse_id, "raw_warehouse_id");
        const wip = requireUuid(b.wip_warehouse_id, "wip_warehouse_id");
        const qty = requireQty(b.qty, "qty");
        const row = (await c.query(
          `SELECT job_card_id, item_id, qty::text, issued_qty::text, status FROM material_request
            WHERE request_id = $1 AND company_id = $2 FOR UPDATE`, [id, s.companyId])).rows[0];
        if (!row) throw new HttpError(404, "NOT_FOUND", "material request not found");
        if (row.status !== "APPROVED") throw new HttpError(400, "BUSINESS_RULE", `this request is ${row.status}; only an approved request can be issued`);
        const left = Dec.parse(row.qty).sub(Dec.parse(row.issued_qty));
        if (Dec.parse(qty).cmp(left) > 0) throw new HttpError(400, "BUSINESS_RULE", `only ${left.toString()} is left to issue on this request`);
        const value = (await c.query(`SELECT post_shop_issue($1,$2,$3,$4,$5,$6)::text AS v`,
          [row.job_card_id, raw, wip, row.item_id, qty, s.userId])).rows[0].v as string;
        await c.query(
          `UPDATE material_request SET issued_qty = issued_qty + $2,
                  status = CASE WHEN issued_qty + $2 >= qty THEN 'COMPLETE' ELSE 'APPROVED' END
            WHERE request_id = $1`, [id, qty]);
        return { status: 201, body: { request_id: id, qty, issued_value: value } };
      });
    },
  },
  {
    // Production order approval: a new order is SUBMITTED until an approver with the matrix grant approves it.
    method: "POST",
    pattern: /^\/api\/v1\/production-orders\/[0-9a-fA-F-]{36}\/approve$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.PLAN");
      const id = requireUuid(path.split("/")[4], "production order id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const row = (await c.query(
          `SELECT status, created_by, doc_number FROM production_order WHERE production_order_id = $1 AND company_id = $2 FOR UPDATE`, [id, s.companyId])).rows[0];
        if (!row) throw new HttpError(404, "NOT_FOUND", "production order not found");
        if (row.status !== "SUBMITTED") throw new HttpError(400, "BUSINESS_RULE", `this production order is ${row.status}; only a submitted order can be approved`);
        if (row.created_by === s.userId) throw new HttpError(400, "SAME_USER_APPROVAL", "the person who created this production order cannot approve it");
        const gate = await approvalGate(c, s, "PRODUCTION_ORDER", id);
        if (gate && !gate.final) return { status: 200, body: await awaitingBody(c, "PRODUCTION_ORDER", id, gate) };
        await c.query(`UPDATE production_order SET status = 'APPROVED' WHERE production_order_id = $1`, [id]);
        return { status: 200, body: { production_order_id: id, doc_number: row.doc_number, status: "APPROVED" } };
      });
    },
  },
  {
    // Point 16: time per process on one job, with the job's total active time (paused time is left out).
    method: "GET",
    pattern: /^\/api\/v1\/job-cards\/[0-9a-fA-F-]{36}\/operation-times$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      const job = (await ctx.db.query(`SELECT plant_id FROM job_card WHERE job_card_id = $1 AND company_id = $2`, [jobId, s.companyId])).rows[0];
      const plants = await plantsAllowed(ctx.db, s);
      if (!job || (plants !== null && !plants.includes(job.plant_id))) throw new HttpError(404, "NOT_FOUND", "job card not found");
      return { status: 200, body: { job_card_id: jobId, ...(await jobOperationTimes(ctx.db, s.companyId, jobId, new Date())) } };
    },
  },
  {
    // Point 16: average active minutes per process, over the jobs where that process is finished.
    method: "GET",
    pattern: /^\/api\/v1\/reports\/operation-averages$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const rows = (await ctx.db.query(
        `SELECT jo.job_card_id, jo.operation_id, o.code, o.name
           FROM job_card_operation jo
           JOIN operation o ON o.operation_id = jo.operation_id
           JOIN job_card jc ON jc.job_card_id = jo.job_card_id
          WHERE jo.company_id = $1 AND jo.status = 'DONE'`,
        [s.companyId])).rows as { job_card_id: string; operation_id: string; code: string; name: string }[];
      const perJob = new Map<string, { code: string; name: string; minutes: number }[]>();
      for (const r of rows) {
        const times = await jobOperationTimes(ctx.db, s.companyId, r.job_card_id, new Date());
        const op = times.operations.find((o) => o.operation_code === r.code);
        const list = perJob.get(r.code) ?? [];
        list.push({ code: r.code, name: r.name, minutes: Number(op?.active_minutes ?? 0) });
        perJob.set(r.code, list);
      }
      const out = [...perJob.entries()].map(([code, list]) => ({
        operation_code: code,
        operation_name: list[0].name,
        jobs: list.length,
        average_active_minutes: (list.reduce((a, x) => a + x.minutes, 0) / list.length).toFixed(1),
      })).sort((a, b) => a.operation_code.localeCompare(b.operation_code));
      return { status: 200, body: out };
    },
  },
  {
    // Point 18: Tally export file (XML) for sales, sales return, purchase and purchase return vouchers in a date range.
    method: "POST",
    pattern: /^\/api\/v1\/tally\/export$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "INVOICE.VIEW");
      const b = bodyObject(ctx.body);
      const from = String(b.from ?? "");
      const to = String(b.to ?? "");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
        throw new HttpError(400, "VALIDATION", "from and to must be dates (YYYY-MM-DD), from on or before to");
      }
      const out = await tallyExportXml(ctx.db, s.companyId, from, to);
      return { status: 200, body: { file_name: `tally-vouchers-${from}-to-${to}.xml`, xml: out.xml, vouchers: out.vouchers, skipped: out.skipped } };
    },
  },
  {
    // Point 19: material per process on one job, against the BOM. Rows above 5% are flagged.
    method: "GET",
    pattern: /^\/api\/v1\/job-cards\/[0-9a-fA-F-]{36}\/material-variance$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      const job = (await ctx.db.query(`SELECT qty::text, plant_id FROM job_card WHERE job_card_id = $1 AND company_id = $2`, [jobId, s.companyId])).rows[0];
      const plants = await plantsAllowed(ctx.db, s);
      if (!job || (plants !== null && !plants.includes(job.plant_id))) throw new HttpError(404, "NOT_FOUND", "job card not found");
      const rows = (await ctx.db.query(
        `SELECT o.code AS operation_code, i.code AS component_code, m.qty_per_unit::text, m.consumed_qty::text
           FROM job_card_material m
           JOIN item i ON i.item_id = m.component_item_id
           LEFT JOIN operation o ON o.operation_id = m.operation_id
          WHERE m.job_card_id = $1
          ORDER BY o.code NULLS LAST, i.code`, [jobId])).rows as { operation_code: string | null; component_code: string; qty_per_unit: string; consumed_qty: string }[];
      const jobQty = Number(job.qty);
      const out = rows.map((r) => {
        const standard = Number(r.qty_per_unit) * jobQty;
        const actual = Number(r.consumed_qty);
        return { operation_code: r.operation_code ?? "(no process)", component_code: r.component_code,
          standard_qty: standard.toFixed(3), actual_qty: actual.toFixed(3), ...materialVariance(standard, actual) };
      });
      return { status: 200, body: { job_card_id: jobId, job_qty: job.qty, limit_pct: MATERIAL_VARIANCE_LIMIT_PCT, rows: out } };
    },
  },
  {
    // Point 19: average material variance per process and component across completed jobs, against the BOM.
    method: "GET",
    pattern: /^\/api\/v1\/reports\/material-variance$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const rows = (await ctx.db.query(
        `SELECT o.code AS operation_code, i.code AS component_code, m.qty_per_unit::text, m.consumed_qty::text, j.qty::text AS job_qty, j.job_card_id
           FROM job_card_material m
           JOIN job_card j ON j.job_card_id = m.job_card_id
           JOIN item i ON i.item_id = m.component_item_id
           LEFT JOIN operation o ON o.operation_id = m.operation_id
          WHERE j.company_id = $1 AND j.status = 'COMPLETED'`,
        [s.companyId])).rows as { operation_code: string | null; component_code: string; qty_per_unit: string; consumed_qty: string; job_qty: string; job_card_id: string }[];
      const groups = new Map<string, { op: string; comp: string; jobs: Set<string>; standard: number; actual: number; flagged: number }>();
      for (const r of rows) {
        const key = `${r.operation_code ?? "(no process)"}|${r.component_code}`;
        const g = groups.get(key) ?? { op: r.operation_code ?? "(no process)", comp: r.component_code, jobs: new Set<string>(), standard: 0, actual: 0, flagged: 0 };
        const standard = Number(r.qty_per_unit) * Number(r.job_qty);
        const actual = Number(r.consumed_qty);
        g.jobs.add(r.job_card_id);
        g.standard += standard;
        g.actual += actual;
        if (materialVariance(standard, actual).flagged) g.flagged += 1;
        groups.set(key, g);
      }
      const out = [...groups.values()].map((g) => ({
        operation_code: g.op,
        component_code: g.comp,
        jobs: g.jobs.size,
        average_standard_qty: (g.standard / g.jobs.size).toFixed(3),
        average_actual_qty: (g.actual / g.jobs.size).toFixed(3),
        ...materialVariance(g.standard, g.actual),
        jobs_over_limit: g.flagged,
      })).sort((a, b) => a.operation_code.localeCompare(b.operation_code) || a.component_code.localeCompare(b.component_code));
      return { status: 200, body: { limit_pct: MATERIAL_VARIANCE_LIMIT_PCT, rows: out } };
    },
  },
  {
    // Point 20: material usage and loss per job: issued, returned, consumed and the gap (loss) per component.
    // A gap is highlighted only on a completed job, where the figures are final. Values need the job cost right.
    method: "GET",
    pattern: /^\/api\/v1\/job-cards\/[0-9a-fA-F-]{36}\/material-loss$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      const job = (await ctx.db.query(`SELECT status, plant_id FROM job_card WHERE job_card_id = $1 AND company_id = $2`, [jobId, s.companyId])).rows[0];
      const plants = await plantsAllowed(ctx.db, s);
      if (!job || (plants !== null && !plants.includes(job.plant_id))) throw new HttpError(404, "NOT_FOUND", "job card not found");
      const withValue = await can(ctx.db, s, "JOB_COST.VIEW");
      const rows = (await ctx.db.query(
        `SELECT i.code AS component_code, m.issued_qty::text, m.returned_qty::text, m.consumed_qty::text,
                m.issued_value::text, m.returned_value::text, m.consumed_value::text
           FROM job_card_material m JOIN item i ON i.item_id = m.component_item_id
          WHERE m.job_card_id = $1 ORDER BY i.code`, [jobId])).rows as Record<string, string>[];
      const completed = job.status === "COMPLETED";
      const out = rows.map((r) => {
        const loss = Dec.parse(r.issued_qty).sub(Dec.parse(r.returned_qty)).sub(Dec.parse(r.consumed_qty));
        const lossValue = Dec.parse(r.issued_value).sub(Dec.parse(r.returned_value)).sub(Dec.parse(r.consumed_value));
        const row: Record<string, unknown> = {
          component_code: r.component_code,
          issued_qty: Dec.parse(r.issued_qty).toString(),
          returned_qty: Dec.parse(r.returned_qty).toString(),
          consumed_qty: Dec.parse(r.consumed_qty).toString(),
          loss_qty: loss.toString(),
          flagged: completed && loss.cmp(Dec.zero(3)) > 0,
        };
        if (withValue) row.loss_value = lossValue.toString();
        return row;
      });
      return { status: 200, body: { job_card_id: jobId, job_status: job.status, completed, rows: out } };
    },
  },
  {
    // Point 8: the job's rejects and scrap by process, with the reason, quantity, operator and time.
    method: "GET",
    pattern: /^\/api\/v1\/job-cards\/[0-9a-fA-F-]{36}\/reject-log$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      const job = (await ctx.db.query(`SELECT plant_id FROM job_card WHERE job_card_id = $1 AND company_id = $2`, [jobId, s.companyId])).rows[0];
      const plants = await plantsAllowed(ctx.db, s);
      if (!job || (plants !== null && !plants.includes(job.plant_id))) throw new HttpError(404, "NOT_FOUND", "job card not found");
      const rows = (await ctx.db.query(
        `SELECT pe.production_entry_id, o.code AS operation_code, o.name AS operation_name, pe.entry_type, pe.qty::text,
                pe.reason_code AS reason, u.display_name AS operator, to_char(pe.entered_at, 'YYYY-MM-DD HH24:MI') AS entered_at
           FROM production_entry pe
           LEFT JOIN operation o ON o.operation_id = pe.operation_id
           LEFT JOIN app_user u ON u.user_id = pe.operator_id
          WHERE pe.job_card_id = $1 AND pe.entry_type IN ('REJECTED', 'SCRAP')
          ORDER BY pe.entered_at, pe.production_entry_id`, [jobId])).rows;
      return { status: 200, body: rows };
    },
  },
  {
    // Point 7: job-order (sub-contract) material by process: issued to the vendor, used, returned unused, still at the vendor.
    method: "GET",
    pattern: /^\/api\/v1\/job-cards\/[0-9a-fA-F-]{36}\/job-order-materials$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      const job = (await ctx.db.query(`SELECT plant_id FROM job_card WHERE job_card_id = $1 AND company_id = $2`, [jobId, s.companyId])).rows[0];
      const plants = await plantsAllowed(ctx.db, s);
      if (!job || (plants !== null && !plants.includes(job.plant_id))) throw new HttpError(404, "NOT_FOUND", "job card not found");
      const rows = (await ctx.db.query(
        `SELECT jo.seq_no, o.code AS operation_code, i.code AS component_code,
                m.vendor_issued_qty::text, m.consumed_qty::text, m.vendor_returned_qty::text,
                (m.vendor_issued_qty - m.vendor_returned_qty - m.consumed_qty)::text AS at_vendor_qty,
                m.vendor_issued_value::numeric(18,2)::text AS vendor_issued_value,
                jo.good_qty::text AS good_qty_from_vendor
           FROM job_card_material m
           JOIN operation o ON o.operation_id = m.operation_id
           JOIN job_card_operation jo ON jo.job_card_id = m.job_card_id AND jo.operation_id = m.operation_id
           JOIN item i ON i.item_id = m.component_item_id
          WHERE m.job_card_id = $1 AND op_job_is_subcontract(m.job_card_id, m.operation_id)
          ORDER BY jo.seq_no, i.code`, [jobId])).rows;
      const withValue = await can(ctx.db, s, "JOB_COST.VIEW");
      return { status: 200, body: rows.map((r: Record<string, unknown>) => (withValue ? r : { ...r, vendor_issued_value: null })) };
    },
  },
  {
    // Point 20: material loss across jobs. One row per job; a loss is flagged only on a completed job.
    method: "GET",
    pattern: /^\/api\/v1\/reports\/material-loss$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const withValue = await can(ctx.db, s, "JOB_COST.VIEW");
      const jobs = (await ctx.db.query(
        `SELECT j.job_card_id, j.doc_number, j.status, i.code AS item_code,
                COALESCE(SUM(m.issued_qty), 0)::text AS issued_qty,
                COALESCE(SUM(m.returned_qty), 0)::text AS returned_qty,
                COALESCE(SUM(m.consumed_qty), 0)::text AS consumed_qty,
                COALESCE(SUM(m.issued_qty - m.returned_qty - m.consumed_qty), 0)::text AS loss_qty,
                COALESCE(SUM(m.issued_value - m.returned_value - m.consumed_value), 0)::text AS loss_value,
                COUNT(*) FILTER (WHERE m.issued_qty - m.returned_qty - m.consumed_qty > 0)::int AS components_with_loss
           FROM job_card j
           JOIN production_order po ON po.production_order_id = j.production_order_id
           JOIN item i ON i.item_id = po.item_id
           LEFT JOIN job_card_material m ON m.job_card_id = j.job_card_id
          WHERE j.company_id = $1
          GROUP BY j.job_card_id, j.doc_number, j.status, i.code
          ORDER BY j.doc_number`, [s.companyId])).rows as Record<string, string | number>[];
      const out = jobs.map((r) => {
        const completed = r.status === "COMPLETED";
        const loss = Dec.parse(String(r.loss_qty));
        const row: Record<string, unknown> = {
          job_card_id: r.job_card_id, doc_number: r.doc_number, item_code: r.item_code, status: r.status,
          issued_qty: Dec.parse(String(r.issued_qty)).toString(), returned_qty: Dec.parse(String(r.returned_qty)).toString(),
          consumed_qty: Dec.parse(String(r.consumed_qty)).toString(), loss_qty: loss.toString(),
          components_with_loss: r.components_with_loss, flagged: completed && loss.cmp(Dec.zero(3)) > 0,
        };
        if (withValue) row.loss_value = Dec.parse(String(r.loss_value)).toString();
        return row;
      });
      return { status: 200, body: out };
    },
  },
  {
    // Planning: per finished product, what customers want, what reserve is wanted, what is available
    // and in production, and how much still has to be produced. Plant users see only their plants.
    method: "GET",
    pattern: /^\/api\/v1\/production-planning$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const plants = await plantsAllowed(ctx.db, s);
      const rows = (await ctx.db.query(
        `WITH products AS (
           SELECT DISTINCT bh.parent_item_id AS item_id
             FROM bom_header bh JOIN bom_version bv USING (bom_id)
            WHERE bh.company_id = $1 AND bv.status = 'APPROVED'
         ),
         open_so AS (
           SELECT sol.item_id, sum(sol.ordered_qty - sol.dispatched_qty - sol.cancelled_qty) AS qty
             FROM sales_order_line sol JOIN sales_order so ON so.sales_order_id = sol.sales_order_id
            WHERE so.company_id = $1 AND so.status IN ('APPROVED','PARTIALLY_COMPLETED')
              AND ($2::uuid[] IS NULL OR so.plant_id = ANY($2::uuid[]))
            GROUP BY sol.item_id
         ),
         stock AS (
           SELECT sb.item_id, sum(sb.on_hand_qty - sb.reserved_qty) AS qty
             FROM stock_balance sb JOIN warehouse w ON w.warehouse_id = sb.warehouse_id
            WHERE sb.company_id = $1 AND w.kind = 'FINISHED'
              AND ($2::uuid[] IS NULL OR sb.plant_id = ANY($2::uuid[]))
            GROUP BY sb.item_id
         ),
         live AS (
           SELECT po.item_id, sum(po.planned_qty - po.produced_qty) AS qty
             FROM production_order po
            WHERE po.company_id = $1 AND po.status IN ('APPROVED','PARTIALLY_COMPLETED')
              AND ($2::uuid[] IS NULL OR po.plant_id = ANY($2::uuid[]))
            GROUP BY po.item_id
         )
         SELECT i.item_id, i.code AS item_code, i.description AS item_description,
                COALESCE(os.qty, 0)::text AS open_so_qty,
                COALESCE(rt.target_qty, 0)::text AS reserve_target,
                COALESCE(st.qty, 0)::text AS available_qty,
                COALESCE(lv.qty, 0)::text AS in_production_qty,
                GREATEST(0, COALESCE(os.qty, 0) + COALESCE(rt.target_qty, 0) - COALESCE(st.qty, 0) - COALESCE(lv.qty, 0))::text AS to_produce_qty,
                (SELECT json_agg(json_build_object('sales_order_line_id', sol.sales_order_line_id, 'sales_order_no', so.doc_number,
                                                   'customer', cu.name, 'open_qty', (sol.ordered_qty - sol.dispatched_qty - sol.cancelled_qty)::text)
                                 ORDER BY so.doc_date, so.doc_number)
                   FROM sales_order_line sol
                   JOIN sales_order so ON so.sales_order_id = sol.sales_order_id
                   JOIN customer cu ON cu.customer_id = so.customer_id
                  WHERE sol.item_id = i.item_id AND so.company_id = $1
                    AND so.status IN ('APPROVED','PARTIALLY_COMPLETED')
                    AND sol.ordered_qty - sol.dispatched_qty - sol.cancelled_qty > 0
                    AND ($2::uuid[] IS NULL OR so.plant_id = ANY($2::uuid[]))) AS open_lines
           FROM products p
           JOIN item i ON i.item_id = p.item_id
           LEFT JOIN open_so os ON os.item_id = i.item_id
           LEFT JOIN production_reserve_target rt ON rt.item_id = i.item_id AND rt.company_id = $1
           LEFT JOIN stock st ON st.item_id = i.item_id
           LEFT JOIN live lv ON lv.item_id = i.item_id
          ORDER BY i.code`,
        [s.companyId, plants])).rows;
      return { status: 200, body: rows };
    },
  },
  {
    // Reserve target: the quantity of a finished product to keep in finished goods stock.
    method: "PUT",
    pattern: /^\/api\/v1\/production-reserve-targets\/[^/]+$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.PLAN");
      const item = requireUuid(path.split("/")[4], "item id");
      const b = bodyObject(ctx.body);
      const raw = String(b.target_qty ?? "");
      if (!/^\d+(\.\d{1,3})?$/.test(raw)) throw new HttpError(400, "VALIDATION", "reserve quantity must be zero or a positive number with up to 3 decimals");
      return idempotentWrite(ctx, s, path, async (c) => {
        await requireSameCompany(c, "item", "item_id", item, s.companyId, "item");
        await c.query(
          `INSERT INTO production_reserve_target (company_id, item_id, target_qty, updated_by) VALUES ($1,$2,$3,$4)
           ON CONFLICT (company_id, item_id) DO UPDATE SET target_qty = EXCLUDED.target_qty, updated_by = EXCLUDED.updated_by, updated_at = now()`,
          [s.companyId, item, raw, s.userId]);
        return { status: 200, body: { item_id: item, target_qty: raw } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/job-cards$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.PLAN");
      const b = bodyObject(ctx.body);
      const po = requireUuid(b.production_order_id, "production_order_id");
      const qty = requireQty(b.qty, "qty");
      return idempotentWrite(ctx, s, path, async (c) => {
        const order = (await c.query(
          `SELECT po.production_order_id, po.plant_id, po.fy_id, po.bom_version_id, po.status, po.planned_qty,
                  COALESCE((SELECT sum(jc.qty) FROM job_card jc WHERE jc.production_order_id = po.production_order_id), 0) AS cut_qty
             FROM production_order po WHERE po.production_order_id = $1 AND po.company_id = $2 FOR UPDATE`,
          [po, s.companyId])).rows[0];
        if (!order) throw new HttpError(404, "NOT_FOUND", "production order not found");
        if (order.status !== "APPROVED") throw new HttpError(400, "BUSINESS_RULE", `a job card can only be cut from an approved production order (this one is ${order.status})`);
        const left = Number(order.planned_qty) - Number(order.cut_qty);
        if (Number(qty) > left) throw new HttpError(400, "OVER_PLANNED", `only ${left} units are left to cut on this production order`);
        const docNo = (await c.query(`SELECT next_doc_number($1, $2, $3, 'JC', NULL) AS n`, [s.companyId, order.plant_id, order.fy_id])).rows[0].n as string;
        const id = (await c.query(
          `INSERT INTO job_card (company_id, plant_id, fy_id, doc_number, production_order_id, bom_version_id, qty, pending_qty, status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$7,'DRAFT') RETURNING job_card_id`,
          [s.companyId, order.plant_id, order.fy_id, docNo, po, order.bom_version_id, qty])).rows[0].job_card_id as string;
        const mats = await c.query(
          `INSERT INTO job_card_material (job_card_id, component_item_id, uom_id, qty_per_unit, required_qty)
           SELECT $1, bc.component_item_id, bc.uom_id, bc.qty_per_unit,
                  round(bc.qty_per_unit * $2::numeric * (1 + bc.scrap_pct / 100), 3)
             FROM bom_component bc WHERE bc.bom_version_id = $3`,
          [id, qty, order.bom_version_id]);
        if (mats.rowCount === 0) throw new HttpError(400, "BUSINESS_RULE", "the BOM has no components; add them before cutting a job card");
        return { status: 201, body: { job_card_id: id, doc_number: docNo, status: "DRAFT", qty, material_lines: mats.rowCount } };
      });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/job-cards$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const rows = (await ctx.db.query(
        `SELECT j.job_card_id, j.doc_number, j.plant_id, j.status, j.qty::text, j.pending_qty::text,
                po.doc_number AS production_order, i.code AS item_code, i.description AS item_description,
                p.code AS plant_code
           FROM job_card j
           JOIN production_order po ON po.production_order_id = j.production_order_id
           JOIN item i ON i.item_id = po.item_id
           JOIN plant p ON p.plant_id = j.plant_id
          WHERE j.company_id=$1 ORDER BY j.doc_number DESC`, [s.companyId])).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/materials$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      const job = (await ctx.db.query(`SELECT 1 FROM job_card WHERE job_card_id=$1 AND company_id=$2`, [jobId, s.companyId])).rowCount;
      if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
      const rows = (await ctx.db.query(
        `SELECT m.job_card_material_id, m.component_item_id, i.code, i.description,
                m.required_qty::text, m.issued_qty::text, m.returned_qty::text, m.consumed_qty::text,
                (m.issued_qty - m.returned_qty - m.consumed_qty)::text AS outstanding_qty,
                m.issued_value::text, m.returned_value::text, m.consumed_value::text,
                CASE WHEN op_job_is_subcontract(m.job_card_id, m.operation_id) THEN (m.vendor_issued_qty - m.vendor_returned_qty - m.consumed_qty)::text ELSE '0.000' END AS at_vendor_qty,
                CASE WHEN op_job_is_subcontract(m.job_card_id, m.operation_id) THEN (m.vendor_issued_value - m.vendor_returned_value - m.consumed_value)::numeric(18,2)::text ELSE '0.00' END AS at_vendor_value
           FROM job_card_material m JOIN item i ON i.item_id = m.component_item_id
          WHERE m.job_card_id=$1 ORDER BY i.code`, [jobId])).rows;
      if (await can(ctx.db, s, "JOB_COST.VIEW")) return { status: 200, body: rows };
      // Without the cost right, the material list shows quantities only.
      return { status: 200, body: rows.map((r: Record<string, unknown>) => ({ ...r, issued_value: null, returned_value: null, consumed_value: null, at_vendor_value: null })) };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/entries$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.ENTRY");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const type = b.entry_type;
        if (typeof type !== "string" || !["START", "PAUSE", "RESUME", "COMPLETE"].includes(type)) {
          throw new HttpError(400, "VALIDATION", "entry_type must be START, PAUSE, RESUME or COMPLETE");
        }
        const job = (await c.query(`SELECT 1 FROM job_card WHERE job_card_id=$1 AND company_id=$2`, [jobId, s.companyId])).rowCount;
        if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
        const entryId = (await c.query(`SELECT post_production_entry($1,$2,$3)::text AS id`, [jobId, type, s.userId])).rows[0].id as string;
        const status = (await c.query(`SELECT status FROM job_card WHERE job_card_id=$1`, [jobId])).rows[0].status;
        return { status: 201, body: { production_entry_id: entryId, entry_type: type, job_status: status } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/release$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.ENTRY");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const job = (await c.query(`SELECT 1 FROM job_card WHERE job_card_id=$1 AND company_id=$2`, [jobId, s.companyId])).rowCount;
        if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
        await c.query(`SELECT release_job($1,$2)`, [jobId, s.userId]);
        return { status: 200, body: { job_card_id: jobId, job_status: "RELEASED" } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/outputs$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.PRODUCE");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const type = b.output_type;
        if (typeof type !== "string" || !["PRODUCED", "REJECTED", "SCRAP"].includes(type)) {
          throw new HttpError(400, "VALIDATION", "output_type must be PRODUCED, REJECTED or SCRAP");
        }
        const qty = requireQty(b.qty, "qty");
        // Remark for this output, kept on the production entry (shown in Recorded production).
        const remark = typeof b.remark === "string" ? b.remark.trim().slice(0, 500) : "";
        // A rejected or scrapped quantity always needs its remark (client point: why it was short, scrap or return).
        if ((type === "REJECTED" || type === "SCRAP") && remark === "") {
          throw new HttpError(400, "VALIDATION", "give the remark for the rejected or scrapped quantity");
        }
        const job = (await c.query(`SELECT 1 FROM job_card WHERE job_card_id=$1 AND company_id=$2`, [jobId, s.companyId])).rowCount;
        if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
        const attachRemark = async () => {
          if (!remark) return;
          await c.query(
            `INSERT INTO production_entry_remark (production_entry_id, remark)
             VALUES ((SELECT production_entry_id FROM production_entry
                       WHERE job_card_id = $1 AND entry_type = $2
                       ORDER BY entered_at DESC, production_entry_id DESC LIMIT 1), $3)`,
            [jobId, type, remark]);
        };
        if (type === "PRODUCED") {
          const wip = requireUuid(b.wip_warehouse_id, "wip_warehouse_id");
          const fg = requireUuid(b.fg_warehouse_id, "fg_warehouse_id");
          const value = (await c.query(`SELECT post_production_output($1,$2,$3,$4,$5,$6)::text AS v`,
            [jobId, type, qty, wip, fg, s.userId])).rows[0].v as string;
          await attachRemark();
          return { status: 201, body: { job_card_id: jobId, output_type: type, qty, material_value: value } };
        }
        await c.query(`SELECT post_production_output($1,$2,$3,NULL,NULL,$4)`, [jobId, type, qty, s.userId]);
        await attachRemark();
        return { status: 201, body: { job_card_id: jobId, output_type: type, qty, material_value: "0.00" } };
      });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/operations$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      const job = (await ctx.db.query(`SELECT qty::text FROM job_card WHERE job_card_id=$1 AND company_id=$2`, [jobId, s.companyId])).rows[0];
      if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
      const rows = (await ctx.db.query(
        `SELECT jo.job_card_operation_id, jo.operation_id, o.code, o.name, jo.is_subcontract, jo.seq_no, jo.status,
                jo.good_qty::text, jo.rejected_qty::text, jo.scrap_qty::text,
                (SELECT COALESCE(sum(accepted_qty),0)::numeric(18,3)::text FROM inspection i WHERE i.source_doc_type='JOB_CARD_OPERATION' AND i.source_doc_id=jo.job_card_operation_id) AS inspected_qty,
                COALESCE(prev.good_qty, $2::numeric)::text AS in_qty,
                (COALESCE(prev.good_qty, $2::numeric) - jo.good_qty - jo.rejected_qty - jo.scrap_qty)::text AS in_process_qty,
                to_char(jo.started_at, 'YYYY-MM-DD HH24:MI') AS started_at,
                to_char(jo.finished_at, 'YYYY-MM-DD HH24:MI') AS finished_at
           FROM job_card_operation jo
           JOIN operation o ON o.operation_id = jo.operation_id
           LEFT JOIN job_card_operation prev ON prev.job_card_id = jo.job_card_id AND prev.seq_no = jo.seq_no - 1
          WHERE jo.job_card_id=$1 ORDER BY jo.seq_no`, [jobId, job.qty])).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/operations\/[^/]+\/actions$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.ENTRY");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      const opId = requireUuid(path.split("/")[6], "operation id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const action = b.action;
        if (typeof action !== "string" || !["START", "PAUSE", "RESUME", "FINISH"].includes(action)) {
          throw new HttpError(400, "VALIDATION", "action must be START, PAUSE, RESUME or FINISH");
        }
        const job = (await c.query(`SELECT 1 FROM job_card WHERE job_card_id=$1 AND company_id=$2`, [jobId, s.companyId])).rowCount;
        if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
        const entryId = (await c.query(`SELECT post_operation_action($1,$2,$3,$4)::text AS id`, [jobId, opId, action, s.userId])).rows[0].id as string;
        const st = (await c.query(`SELECT j.status AS job_status, jo.status AS operation_status FROM job_card j
                     JOIN job_card_operation jo ON jo.job_card_id = j.job_card_id
                    WHERE j.job_card_id=$1 AND jo.operation_id=$2`, [jobId, opId])).rows[0];
        return { status: 201, body: { production_entry_id: entryId, action, job_status: st.job_status, operation_status: st.operation_status } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/operations\/[^/]+\/outputs$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.PRODUCE");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      const opId = requireUuid(path.split("/")[6], "operation id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const qty = requireQty(b.qty, "qty");
        const job = (await c.query(`SELECT 1 FROM job_card WHERE job_card_id=$1 AND company_id=$2`, [jobId, s.companyId])).rowCount;
        if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
        const good = (await c.query(`SELECT post_operation_output($1,$2,$3,$4)::text AS v`, [jobId, opId, qty, s.userId])).rows[0].v as string;
        return { status: 201, body: { job_card_id: jobId, operation_id: opId, qty, good_qty: good } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/operations\/[^/]+\/rejects$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.PRODUCE");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      const opId = requireUuid(path.split("/")[6], "operation id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const kind = b.kind;
        if (typeof kind !== "string" || !["REJECTED", "SCRAP"].includes(kind)) {
          throw new HttpError(400, "VALIDATION", "kind must be REJECTED or SCRAP");
        }
        const qty = requireQty(b.qty, "qty");
        const reason = typeof b.reason_code === "string" ? b.reason_code.trim() : "";
        const wip = requireUuid(b.wip_warehouse_id, "wip_warehouse_id");
        const store = requireUuid(b.store_warehouse_id, "store_warehouse_id");
        const job = (await c.query(`SELECT 1 FROM job_card WHERE job_card_id=$1 AND company_id=$2`, [jobId, s.companyId])).rowCount;
        if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
        const value = (await c.query(`SELECT post_operation_reject($1,$2,$3,$4,$5,$6,$7,$8)::text AS v`,
          [jobId, opId, kind, qty, reason, wip, store, s.userId])).rows[0].v as string;
        return { status: 201, body: { job_card_id: jobId, operation_id: opId, kind, qty, reason_code: reason, material_value: value } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/operations\/[^/]+\/inspections$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.PRODUCE");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      const opId = requireUuid(path.split("/")[6], "operation id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const qty = requireQty(b.qty, "qty");
        const job = (await c.query(`SELECT 1 FROM job_card WHERE job_card_id=$1 AND company_id=$2`, [jobId, s.companyId])).rowCount;
        if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
        const id = (await c.query(`SELECT post_operation_inspection($1,$2,$3,$4)::text AS id`, [jobId, opId, qty, s.userId])).rows[0].id as string;
        return { status: 201, body: { inspection_id: id, job_card_id: jobId, operation_id: opId, qty, accepted_qty: qty } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/operations\/[^/]+\/vendor-issues$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.ISSUE");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      const opId = requireUuid(path.split("/")[6], "operation id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const item = requireUuid(b.item_id, "item_id");
        const qty = requireQty(b.qty, "qty");
        const raw = requireUuid(b.raw_warehouse_id, "raw_warehouse_id");
        const vendor = requireUuid(b.vendor_warehouse_id, "vendor_warehouse_id");
        const job = (await c.query(`SELECT 1 FROM job_card WHERE job_card_id=$1 AND company_id=$2`, [jobId, s.companyId])).rowCount;
        if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
        const value = (await c.query(`SELECT post_vendor_issue($1,$2,$3,$4,$5,$6,$7)::text AS v`,
          [jobId, opId, item, qty, raw, vendor, s.userId])).rows[0].v as string;
        return { status: 201, body: { job_card_id: jobId, operation_id: opId, item_id: item, qty, issued_value: value } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/operations\/[^/]+\/vendor-receipts$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.PRODUCE");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      const opId = requireUuid(path.split("/")[6], "operation id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const qty = requireQty(b.qty, "qty");
        const vendor = requireUuid(b.vendor_warehouse_id, "vendor_warehouse_id");
        const job = (await c.query(`SELECT 1 FROM job_card WHERE job_card_id=$1 AND company_id=$2`, [jobId, s.companyId])).rowCount;
        if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
        const value = (await c.query(`SELECT post_vendor_receipt($1,$2,$3,$4,$5)::text AS v`,
          [jobId, opId, qty, vendor, s.userId])).rows[0].v as string;
        const good = (await c.query(`SELECT good_qty::text AS g FROM job_card_operation WHERE job_card_id=$1 AND operation_id=$2`, [jobId, opId])).rows[0].g;
        return { status: 201, body: { job_card_id: jobId, operation_id: opId, qty, good_qty: good, material_value: value } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/vendor-returns$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PRODUCTION.RETURN");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const b = bodyObject(ctx.body);
        const item = requireUuid(b.item_id, "item_id");
        const qty = requireQty(b.qty, "qty");
        const vendor = requireUuid(b.vendor_warehouse_id, "vendor_warehouse_id");
        const raw = requireUuid(b.raw_warehouse_id, "raw_warehouse_id");
        const job = (await c.query(`SELECT 1 FROM job_card WHERE job_card_id=$1 AND company_id=$2`, [jobId, s.companyId])).rowCount;
        if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
        const value = (await c.query(`SELECT post_vendor_return($1,$2,$3,$4,$5,$6)::text AS v`,
          [jobId, item, qty, vendor, raw, s.userId])).rows[0].v as string;
        return { status: 201, body: { job_card_id: jobId, item_id: item, qty, returned_value: value } };
      });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/cost$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "JOB_COST.VIEW");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      const job = (await ctx.db.query(`SELECT 1 FROM job_card WHERE job_card_id=$1 AND company_id=$2`, [jobId, s.companyId])).rowCount;
      if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
      const cost = (await ctx.db.query(
        `SELECT COALESCE(SUM(issued_value),0)::text AS issued, COALESCE(SUM(returned_value),0)::text AS returned,
                COALESCE(SUM(consumed_value),0)::text AS consumed,
                COALESCE(SUM(issued_value - returned_value - consumed_value),0)::text AS at_shop_floor
           FROM job_card_material WHERE job_card_id=$1`, [jobId])).rows[0];
      const finished = (await ctx.db.query(
        `SELECT COALESCE(SUM(value_amount),0)::text AS v FROM stock_ledger
          WHERE source_doc_type='JOB_CARD_OUTPUT' AND source_doc_id=$1 AND movement_type='RECEIPT_FG'`, [jobId])).rows[0].v;
      // Point 15: job work. Material sent to vendors for sub-contract processes, and the part still at the vendor.
      const jobWork = (await ctx.db.query(
        `SELECT COALESCE(SUM(vendor_issued_value),0)::text AS issued,
                COALESCE(SUM(CASE WHEN op_job_is_subcontract(job_card_id, operation_id) THEN vendor_issued_value - vendor_returned_value - consumed_value ELSE 0 END),0)::text AS at_vendor
           FROM job_card_material WHERE job_card_id=$1`, [jobId])).rows[0];
      return { status: 200, body: { job_card_id: jobId, material_issued: cost.issued, material_returned: cost.returned,
        material_consumed: cost.consumed, material_at_shop_floor: cost.at_shop_floor, finished_goods_value: finished,
        job_work_material_issued: jobWork.issued, job_work_material_at_vendor: jobWork.at_vendor } };
    },
  },
  // Stage 5C: job cost report across jobs. Same figures as /job-cards/{id}/cost, one row per job.
  {
    method: "GET",
    pattern: /^\/api\/v1\/job-cost-report$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "PRODUCTION.VIEW");
      const rows = (await ctx.db.query(
        `SELECT x.*, CASE WHEN x.finished_qty::numeric > 0
                  THEN (x.material_consumed::numeric / x.finished_qty::numeric)::numeric(18,2)::text END AS material_cost_per_finished_unit
           FROM (
         SELECT j.job_card_id, j.doc_number, po.doc_number AS production_order, i.code AS item_code, i.description AS item_description,
                j.qty::text AS job_qty, j.status,
                COALESCE((SELECT SUM(l.qty_in) FROM stock_ledger l
                           WHERE l.source_doc_type='JOB_CARD_OUTPUT' AND l.source_doc_id=j.job_card_id AND l.movement_type='RECEIPT_FG'), 0)::text AS finished_qty,
                COALESCE((SELECT SUM(m.issued_value) FROM job_card_material m WHERE m.job_card_id=j.job_card_id), 0)::numeric(18,2)::text AS material_issued,
                COALESCE((SELECT SUM(m.returned_value) FROM job_card_material m WHERE m.job_card_id=j.job_card_id), 0)::numeric(18,2)::text AS material_returned,
                COALESCE((SELECT SUM(m.consumed_value) FROM job_card_material m WHERE m.job_card_id=j.job_card_id), 0)::numeric(18,2)::text AS material_consumed,
                COALESCE((SELECT SUM(m.issued_value - m.returned_value - m.consumed_value) FROM job_card_material m WHERE m.job_card_id=j.job_card_id), 0)::numeric(18,2)::text AS material_at_shop_floor,
                COALESCE((SELECT SUM(l.value_amount) FROM stock_ledger l
                           WHERE l.source_doc_type='JOB_CARD_OUTPUT' AND l.source_doc_id=j.job_card_id AND l.movement_type='RECEIPT_FG'), 0)::numeric(18,2)::text AS finished_goods_value,
                COALESCE((SELECT SUM(m.vendor_issued_value) FROM job_card_material m WHERE m.job_card_id=j.job_card_id), 0)::numeric(18,2)::text AS job_work_material_issued,
                COALESCE((SELECT SUM(m.vendor_issued_value - m.vendor_returned_value - m.consumed_value) FROM job_card_material m
                           WHERE m.job_card_id=j.job_card_id AND op_job_is_subcontract(m.job_card_id, m.operation_id)), 0)::numeric(18,2)::text AS job_work_material_at_vendor
           FROM job_card j
           JOIN production_order po ON po.production_order_id = j.production_order_id
           JOIN item i ON i.item_id = po.item_id
          WHERE j.company_id = $1
         ) x
          ORDER BY x.doc_number`, [s.companyId])).rows;
      // material_cost_per_finished_unit = material consumed / finished quantity; blank until something is finished.
      if (await can(ctx.db, s, "JOB_COST.VIEW")) return { status: 200, body: rows };
      // Without the cost right the report shows jobs and quantities only.
      const COST_FIELDS = ["material_issued", "material_returned", "material_consumed", "material_at_shop_floor", "finished_goods_value", "material_cost_per_finished_unit", "job_work_material_issued", "job_work_material_at_vendor"];
      return { status: 200, body: rows.map((r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).filter(([k]) => !COST_FIELDS.includes(k)))) };
    },
  },
  {
    // Point 17: owner report of cost and time per finished or semi-finished item, over its jobs. Owner and admin only.
    method: "GET",
    pattern: /^\/api\/v1\/reports\/item-cost-time$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "JOB_COST.VIEW");
      const jobs = (await ctx.db.query(
        `SELECT j.job_card_id, i.item_id, i.code AS item_code, i.description AS item_description, ic.item_class,
                COALESCE((SELECT SUM(l.qty_in) FROM stock_ledger l
                           WHERE l.source_doc_type='JOB_CARD_OUTPUT' AND l.source_doc_id=j.job_card_id AND l.movement_type='RECEIPT_FG'), 0)::text AS finished_qty,
                COALESCE((SELECT SUM(m.consumed_value) FROM job_card_material m WHERE m.job_card_id=j.job_card_id), 0)::text AS material_consumed,
                COALESCE((SELECT SUM(l.value_amount) FROM stock_ledger l
                           WHERE l.source_doc_type='JOB_CARD_OUTPUT' AND l.source_doc_id=j.job_card_id AND l.movement_type='RECEIPT_FG'), 0)::text AS finished_value
           FROM job_card j
           JOIN production_order po ON po.production_order_id = j.production_order_id
           JOIN item i ON i.item_id = po.item_id
           JOIN item_category ic ON ic.category_id = i.category_id
          WHERE j.company_id = $1 AND ic.item_class IN ('FINISHED', 'SEMI_FINISHED')`,
        [s.companyId])).rows as { job_card_id: string; item_id: string; item_code: string; item_description: string; item_class: string;
          finished_qty: string; material_consumed: string; finished_value: string }[];
      const now = new Date();
      const byItem = new Map<string, { code: string; description: string; item_class: string; jobs: number; finished: number;
        materialCost: number; finishedValue: number; minutes: number }>();
      for (const j of jobs) {
        const times = await jobOperationTimes(ctx.db, s.companyId, j.job_card_id, now);
        const row = byItem.get(j.item_id) ?? { code: j.item_code, description: j.item_description, item_class: j.item_class,
          jobs: 0, finished: 0, materialCost: 0, finishedValue: 0, minutes: 0 };
        row.jobs += 1;
        row.finished += Number(j.finished_qty);
        row.materialCost += Number(j.material_consumed);
        row.finishedValue += Number(j.finished_value);
        row.minutes += Number(times.job_active_minutes);
        byItem.set(j.item_id, row);
      }
      const body = [...byItem.values()].sort((a, b) => a.code.localeCompare(b.code)).map((r) => ({
        item_code: r.code,
        item_description: r.description,
        item_class: r.item_class,
        jobs: r.jobs,
        finished_qty: r.finished.toFixed(3),
        material_consumed_value: r.materialCost.toFixed(2),
        finished_goods_value: r.finishedValue.toFixed(2),
        material_cost_per_unit: r.finished > 0 ? (r.materialCost / r.finished).toFixed(2) : null,
        active_minutes_total: r.minutes.toFixed(1),
        active_minutes_per_unit: r.finished > 0 ? (r.minutes / r.finished).toFixed(2) : null,
      }));
      return { status: 200, body };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/job-cards\/[^/]+\/operation-costs$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "JOB_COST.VIEW");
      const jobId = requireUuid(path.split("/")[4], "job card id");
      const job = (await ctx.db.query(`SELECT 1 FROM job_card WHERE job_card_id=$1 AND company_id=$2`, [jobId, s.companyId])).rowCount;
      if (!job) throw new HttpError(404, "NOT_FOUND", "job card not found");
      // Material cost grouped by the operation it was issued or consumed in. Materials with no operation are shown on their own row.
      const rows = (await ctx.db.query(
        `SELECT m.operation_id, o.code AS operation_code, o.name AS operation_name, jo.seq_no,
                COALESCE(SUM(m.issued_value),0)::numeric(18,2)::text AS material_issued,
                COALESCE(SUM(m.returned_value),0)::numeric(18,2)::text AS material_returned,
                COALESCE(SUM(m.consumed_value),0)::numeric(18,2)::text AS material_consumed,
                COALESCE(SUM(m.issued_value - m.returned_value - m.consumed_value),0)::numeric(18,2)::text AS material_at_shop_floor
           FROM job_card_material m
           LEFT JOIN operation o ON o.operation_id = m.operation_id
           LEFT JOIN job_card_operation jo ON jo.job_card_id = m.job_card_id AND jo.operation_id = m.operation_id
          WHERE m.job_card_id = $1
          GROUP BY m.operation_id, o.code, o.name, jo.seq_no
          ORDER BY jo.seq_no NULLS LAST, o.code NULLS LAST`, [jobId])).rows;
      const total = (await ctx.db.query(
        `SELECT COALESCE(SUM(issued_value),0)::numeric(18,2)::text AS material_issued,
                COALESCE(SUM(returned_value),0)::numeric(18,2)::text AS material_returned,
                COALESCE(SUM(consumed_value),0)::numeric(18,2)::text AS material_consumed,
                COALESCE(SUM(issued_value - returned_value - consumed_value),0)::numeric(18,2)::text AS material_at_shop_floor
           FROM job_card_material WHERE job_card_id = $1`, [jobId])).rows[0];
      return { status: 200, body: { job_card_id: jobId, operations: rows, total } };
    },
  },
];
routes.push(...purchaseRoutes);
// Sales orders and receipts (Stage 2). Line values are computed with the shared calc package, then stored (gap G7).
const salesRoutes: { method: string; pattern: RegExp; handler: (ctx: Ctx, path: string) => Promise<Result> }[] = [
  {
    method: "POST",
    pattern: /^\/api\/v1\/sales-orders$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "SALES_ORDER.CREATE");
      const b = bodyObject(ctx.body);
      const customer = requireUuid(b.customer_id, "customer_id");
      const plant = requireUuid(b.plant_id, "plant_id");
      const fy = requireUuid(b.fy_id, "fy_id");
      if (typeof b.doc_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.doc_date)) {
        throw new HttpError(400, "VALIDATION", "doc_date must be a date (YYYY-MM-DD)");
      }
      const orderType = b.order_type ?? "REGULAR";
      if (!["REGULAR", "JOB", "SAMPLE", "BLANKET"].includes(orderType as string)) {
        throw new HttpError(400, "VALIDATION", "order_type must be REGULAR, JOB, SAMPLE or BLANKET");
      }
      const lines = parseOrderLines(b.lines, orderType as string);
      return idempotentWrite(ctx, s, path, async (c) => {
        await requireSameCompany(c, "customer", "customer_id", customer, s.companyId, "customer");
        await requireSameCompany(c, "plant", "plant_id", plant, s.companyId, "plant");
        await requireSameCompany(c, "financial_year", "fy_id", fy, s.companyId, "financial year");
        for (const l of lines) {
          await requireSameCompany(c, "item", "item_id", l.item_id, s.companyId, "item");
          await requireSameCompany(c, "uom", "uom_id", l.uom_id, s.companyId, "unit");
        }
        let taxable = Dec.zero(MONEY_SCALE);
        let tax = Dec.zero(MONEY_SCALE);
        const computed = lines.map((l) => {
          const value = lineValue(Dec.parse(l.qty), Dec.parse(l.rate), Dec.parse(l.discount_pct));
          const lineTax = taxValue(value, Dec.parse(l.tax_rate_pct));
          taxable = taxable.add(value);
          tax = tax.add(lineTax);
          return { value, rate: l.tax_rate_pct };
        });
        const total = taxable.add(tax);
        // Place of supply is the delivery state (Q15). If not given, the customer's state is used.
        const deliveryState = typeof b.delivery_state_code === "string" && /^\d{2}$/.test(b.delivery_state_code)
          ? b.delivery_state_code
          : (await c.query(`SELECT state_code FROM customer WHERE customer_id = $1`, [customer])).rows[0].state_code as string;
        // Client rule: a customer PO number is mandatory on every sales order.
        if (typeof b.customer_po_no !== "string" || b.customer_po_no.trim() === "") {
          throw new HttpError(400, "VALIDATION", "the customer PO number is required on a sales order");
        }
        const docNo = (await c.query(`SELECT next_doc_number($1, $2, $3, 'SO', NULL) AS n`, [s.companyId, plant, fy])).rows[0].n as string;
        // Point 3: bill-to and ship-to must be addresses of this customer. If not given, the customer's default of that kind is used.
        const billTo = await pickCustomerAddress(c, customer, "BILL_TO", b.bill_to_address_id);
        const shipTo = await pickCustomerAddress(c, customer, "SHIP_TO", b.ship_to_address_id);
        const order = (await c.query(
          `INSERT INTO sales_order (company_id, plant_id, fy_id, doc_number, doc_date, order_type, customer_id,
                                    customer_po_no, status, total_value, created_by, updated_by, delivery_state_code,
                                    bill_to_address_id, ship_to_address_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'DRAFT',$9,$10,$10,$11,$12,$13) RETURNING sales_order_id`,
          [s.companyId, plant, fy, docNo, b.doc_date, orderType, customer,
            String(b.customer_po_no).trim(), total.toString(), s.userId, deliveryState, billTo, shipTo],
        )).rows[0].sales_order_id as string;
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i];
          const rawLine = bodyObject((b.lines as unknown[])[i]);
          // Point 3: the delivery schedule of the line, saved with the order. Slots must go forward and add up to the line quantity.
          let slots: { due: string; qty: string }[] = [];
          if (rawLine.schedule !== undefined && rawLine.schedule !== null) {
            if (!Array.isArray(rawLine.schedule)) throw new HttpError(400, "VALIDATION", `lines[${i + 1}].schedule must be a list`);
            let total = Dec.zero(3);
            let lastDate = "";
            for (const [k, raw] of rawLine.schedule.entries()) {
              const slot = bodyObject(raw);
              if (typeof slot.due_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(slot.due_date)) throw new HttpError(400, "VALIDATION", `line ${i + 1}, slot ${k + 1}: due date must be a date`);
              if (slot.due_date <= lastDate) throw new HttpError(400, "VALIDATION", `line ${i + 1}, slot ${k + 1}: dates must go forward`);
              const q = requireQty(slot.qty, `line ${i + 1}, slot ${k + 1} qty`);
              total = total.add(Dec.parse(q));
              slots.push({ due: slot.due_date, qty: q });
              lastDate = slot.due_date;
            }
            if (slots.length > 0 && total.cmp(Dec.parse(l.qty)) !== 0) {
              throw new HttpError(400, "VALIDATION", `line ${i + 1}: the schedule adds up to ${total.toString()} but the line is ${l.qty}`);
            }
          }
          const lineId = (await c.query(
            `INSERT INTO sales_order_line (sales_order_id, line_no, item_id, uom_id, ordered_qty, rate, discount_pct, line_value, tax_rate_pct)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING sales_order_line_id`,
            [order, i + 1, l.item_id, l.uom_id, l.qty, l.rate, l.discount_pct, computed[i].value.toString(), computed[i].rate],
          )).rows[0].sales_order_line_id as string;
          for (const [k, sl] of slots.entries()) {
            await c.query(
              `INSERT INTO sales_order_schedule (company_id, sales_order_line_id, seq_no, due_date, qty) VALUES ($1,$2,$3,$4,$5)`,
              [s.companyId, lineId, k + 1, sl.due, sl.qty]);
          }
        }
        return {
          status: 201,
          body: {
            sales_order_id: order, doc_number: docNo, status: "DRAFT",
            taxable_value: taxable.toString(), tax_value: tax.toString(), total_value: total.toString(),
          },
        };
      });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/sales-orders$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "SALES_ORDER.VIEW");
      const rows = (await ctx.db.query(
        `SELECT so.sales_order_id, so.doc_number, so.doc_date, so.status, so.total_value, c.code AS customer_code,
                so.approved_by, so.approved_at, so.credit_override_by
           FROM sales_order so JOIN customer c ON c.customer_id = so.customer_id
          WHERE so.company_id = $1 ORDER BY so.doc_date DESC, so.doc_number DESC LIMIT 200`,
        [s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/sales-orders\/[0-9a-fA-F-]{36}\/approve$/,
    handler: async (ctx, path) => {
      const id = path.split("/")[4];
      const s = await requirePermission(ctx, "SALES_ORDER.APPROVE");
      const b = (ctx.body && typeof ctx.body === "object" ? ctx.body : {}) as Record<string, unknown>;
      const override = b.override === true;
      return idempotentWrite(ctx, s, path, async (c) => {
        await c.query(`SELECT approve_sales_order($1, $2, $3)`, [id, s.userId, override]);
        // Read in a second statement: the row changed in the statement above.
        const row = (await c.query(
          `SELECT sales_order_id, doc_number, status, total_value, approved_by, approved_at, credit_override_by
             FROM sales_order WHERE sales_order_id = $1`,
          [id],
        )).rows[0];
        return { status: 200, body: row };
      });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/sales-orders\/[0-9a-fA-F-]{36}\/invoice-preview$/,
    handler: async (ctx, path) => {
      const id = path.split("/")[4];
      const s = await requirePermission(ctx, "SALES_ORDER.VIEW");
      const order = (await ctx.db.query(
        `SELECT so.doc_number, so.status, so.delivery_state_code, co.state_code AS company_state, co.rounding_mode
           FROM sales_order so JOIN company co ON co.company_id = so.company_id
          WHERE so.sales_order_id = $1 AND so.company_id = $2`,
        [id, s.companyId],
      )).rows[0];
      if (!order) throw new HttpError(404, "NOT_FOUND", "no sales order with that number");
      const lines = (await ctx.db.query(
        `SELECT sol.line_no, i.code AS item_code, i.hsn_code, sol.ordered_qty, sol.rate, sol.discount_pct,
                sol.tax_rate_pct, sol.line_value
           FROM sales_order_line sol JOIN item i ON i.item_id = sol.item_id
          WHERE sol.sales_order_id = $1 ORDER BY sol.line_no`,
        [id],
      )).rows;
      // Same-state supply takes CGST and SGST; any other state takes IGST (Q15, delivery state).
      const sameState = order.delivery_state_code === order.company_state;
      const totals = invoiceTotals(
        lines.map((l) => ({
          qty: Dec.parse(l.ordered_qty as string), rate: Dec.parse(l.rate as string),
          discountPct: Dec.parse(l.discount_pct as string), taxRatePct: Dec.parse(l.tax_rate_pct as string),
        })),
        Dec.zero(MONEY_SCALE),
        order.rounding_mode as RoundingPolicy,
      );
      let cgst = Dec.zero(MONEY_SCALE);
      let sgst = Dec.zero(MONEY_SCALE);
      let igst = Dec.zero(MONEY_SCALE);
      const outLines = lines.map((l, i) => {
        const split = gstSplit(totals.lines[i].taxable, Dec.parse(l.tax_rate_pct as string), sameState);
        cgst = cgst.add(split.cgst);
        sgst = sgst.add(split.sgst);
        igst = igst.add(split.igst);
        return {
          line_no: l.line_no, item_code: l.item_code, hsn_code: l.hsn_code,
          qty: l.ordered_qty, rate: l.rate, discount_pct: l.discount_pct, tax_rate_pct: l.tax_rate_pct,
          taxable_value: totals.lines[i].taxable.toString(),
          cgst: split.cgst.toString(), sgst: split.sgst.toString(), igst: split.igst.toString(),
          line_total: totals.lines[i].total.toString(),
        };
      });
      return {
        status: 200,
        body: {
          sales_order_id: id,
          doc_number: order.doc_number,
          place_of_supply: order.delivery_state_code,
          supply_type: sameState ? "INTRA_STATE" : "INTER_STATE",
          lines: outLines,
          taxable_value: totals.taxable.toString(),
          cgst: cgst.toString(),
          sgst: sgst.toString(),
          igst: igst.toString(),
          tax_value: totals.tax.toString(),
          rounding_off: totals.roundingOff.toString(),
          net_value: totals.net.toString(),
          rounding_mode: order.rounding_mode,
        },
      };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/sales-receipts$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "RECEIPT.CREATE");
      const b = bodyObject(ctx.body);
      const customer = requireUuid(b.customer_id, "customer_id");
      const plant = requireUuid(b.plant_id, "plant_id");
      const fy = requireUuid(b.fy_id, "fy_id");
      if (typeof b.doc_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.doc_date)) {
        throw new HttpError(400, "VALIDATION", "doc_date must be a date (YYYY-MM-DD)");
      }
      if (typeof b.amount !== "string" || !/^\d{1,14}(\.\d{1,2})?$/.test(b.amount) || Dec.parse(b.amount).cmp(Dec.zero(2)) <= 0) {
        throw new HttpError(400, "VALIDATION", "amount must be a positive amount with up to two decimals");
      }
      return idempotentWrite(ctx, s, path, async (c) => {
        await requireSameCompany(c, "customer", "customer_id", customer, s.companyId, "customer");
        await requireSameCompany(c, "plant", "plant_id", plant, s.companyId, "plant");
        await requireSameCompany(c, "financial_year", "fy_id", fy, s.companyId, "financial year");
        const docNo = (await c.query(`SELECT next_doc_number($1, $2, $3, 'RC', NULL) AS n`, [s.companyId, plant, fy])).rows[0].n as string;
        const id = (await c.query(
          `INSERT INTO sales_receipt (company_id, plant_id, fy_id, doc_number, doc_date, customer_id, amount, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING sales_receipt_id`,
          [s.companyId, plant, fy, docNo, b.doc_date, customer, b.amount, s.userId],
        )).rows[0].sales_receipt_id as string;
        return { status: 201, body: { sales_receipt_id: id, doc_number: docNo, amount: b.amount } };
      });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/customers\/[0-9a-fA-F-]{36}\/credit$/,
    handler: async (ctx, path) => {
      const id = path.split("/")[4];
      const s = await requirePermission(ctx, "SALES_ORDER.VIEW");
      const row = (await ctx.db.query(
        `SELECT credit_limit FROM customer WHERE customer_id = $1 AND company_id = $2`, [id, s.companyId],
      )).rows[0];
      if (!row) throw new HttpError(404, "NOT_FOUND", "no customer with that number");
      const outstanding = (await ctx.db.query(`SELECT customer_outstanding($1, $2) AS n`, [s.companyId, id])).rows[0].n as string;
      const limit = row.credit_limit as string;
      const hasLimit = Dec.parse(limit).cmp(Dec.zero(2)) > 0;
      return {
        status: 200,
        body: {
          customer_id: id,
          credit_limit: limit,
          limit_applies: hasLimit,
          outstanding,
          available: hasLimit ? Dec.parse(limit).sub(Dec.parse(outstanding)).toString() : null,
        },
      };
    },
  },
  // Stage 2B: one order with its lines and status, for the order screen.
  {
    method: "GET",
    pattern: /^\/api\/v1\/sales-orders\/[0-9a-fA-F-]{36}$/,
    handler: async (ctx, path) => {
      const id = requireUuid(path.split("/")[4], "sales order id");
      const s = await requirePermission(ctx, "SALES_ORDER.VIEW");
      const head = (await ctx.db.query(
        `SELECT so.sales_order_id, so.doc_number, so.doc_date, so.status, so.order_type, so.customer_po_no,
                so.total_value::text, so.delivery_state_code, so.plant_id, so.fy_id,
                so.approved_by, so.approved_at, so.credit_override_by, so.created_by,
                so.short_close_reason, so.short_closed_at,
                c.code AS customer_code, c.name AS customer_name
           FROM sales_order so JOIN customer c ON c.customer_id = so.customer_id
          WHERE so.sales_order_id = $1 AND so.company_id = $2`,
        [id, s.companyId],
      )).rows[0];
      if (!head) throw new HttpError(404, "NOT_FOUND", "no sales order with that number");
      const lines = (await ctx.db.query(
        `SELECT sol.sales_order_line_id, sol.line_no, sol.item_id, i.code AS item_code, sol.uom_id, sol.ordered_qty::text, sol.dispatched_qty::text,
                sol.invoiced_qty::text, sol.rate::text, sol.discount_pct::text, sol.tax_rate_pct::text, sol.line_value::text
           FROM sales_order_line sol JOIN item i ON i.item_id = sol.item_id
          WHERE sol.sales_order_id = $1 ORDER BY sol.line_no`,
        [id],
      )).rows;
      return { status: 200, body: { ...head, next_step: salesNextStep(head.status), lines } };
    },
  },
  // Point 12: delivery challans and invoices already posted against one sales order, for reprinting.
  {
    method: "GET",
    pattern: /^\/api\/v1\/sales-orders\/[0-9a-fA-F-]{36}\/dispatch-documents$/,
    handler: async (ctx, path) => {
      const id = requireUuid(path.split("/")[4], "sales order id");
      const s = await requirePermission(ctx, "SALES_ORDER.VIEW");
      const plants = await plantsAllowed(ctx.db, s);
      const so = (await ctx.db.query(
        `SELECT plant_id FROM sales_order WHERE sales_order_id = $1 AND company_id = $2`, [id, s.companyId])).rows[0];
      if (!so || (plants !== null && !plants.includes(so.plant_id))) throw new HttpError(404, "NOT_FOUND", "no sales order with that number");
      const challans = (await ctx.db.query(
        `SELECT delivery_challan_id AS id, doc_number, doc_date::text FROM delivery_challan
          WHERE sales_order_id = $1 AND company_id = $2 ORDER BY doc_date, doc_number`, [id, s.companyId])).rows;
      const invoices = (await ctx.db.query(
        `SELECT sales_invoice_id AS id, doc_number, doc_date::text, status FROM sales_invoice
          WHERE sales_order_id = $1 AND company_id = $2 ORDER BY doc_date, doc_number`, [id, s.companyId])).rows;
      return { status: 200, body: { challans, invoices } };
    },
  },
  // Stage 2B: short-close an approved order before it is complete. A reason is required and is kept on the order.
  {
    method: "POST",
    pattern: /^\/api\/v1\/sales-orders\/[0-9a-fA-F-]{36}\/short-close$/,
    handler: async (ctx, path) => {
      const id = requireUuid(path.split("/")[4], "sales order id");
      const s = await requirePermission(ctx, "SALES_ORDER.APPROVE");
      const b = bodyObject(ctx.body);
      const reason = typeof b.reason === "string" ? b.reason.trim() : "";
      if (reason.length < 3) throw new HttpError(400, "VALIDATION", "a reason is needed to short-close an order");
      return idempotentWrite(ctx, s, path, async (c) => {
        const row = (await c.query(
          `SELECT status FROM sales_order WHERE sales_order_id = $1 AND company_id = $2 FOR UPDATE`, [id, s.companyId],
        )).rows[0];
        if (!row) throw new HttpError(404, "NOT_FOUND", "no sales order with that number");
        if (!["APPROVED", "PARTIALLY_COMPLETED"].includes(row.status as string)) {
          throw new HttpError(400, "BUSINESS_RULE", `only an approved order can be short-closed; this order is ${row.status}`);
        }
        await c.query(
          `UPDATE sales_order SET status = 'CLOSED', short_close_reason = $2, short_closed_by = $3, short_closed_at = now(),
                                  updated_by = $3, updated_at = now()
            WHERE sales_order_id = $1`,
          [id, reason, s.userId],
        );
        await c.query(`UPDATE sales_order_line SET allocated_qty = 0 WHERE sales_order_id = $1`, [id]);
        const saved = (await c.query(
          `SELECT sales_order_id, doc_number, status, short_close_reason, short_closed_at FROM sales_order WHERE sales_order_id = $1`,
          [id],
        )).rows[0];
        return { status: 200, body: saved };
      });
    },
  },
  // Stage 2B: customer receipts, newest first.
  {
    method: "GET",
    pattern: /^\/api\/v1\/sales-receipts$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "RECEIPT.VIEW");
      const rows = (await ctx.db.query(
        `SELECT r.sales_receipt_id, r.doc_number, r.doc_date, r.amount::text, c.code AS customer_code, c.name AS customer_name
           FROM sales_receipt r JOIN customer c ON c.customer_id = r.customer_id
          WHERE r.company_id = $1 ORDER BY r.doc_date DESC, r.doc_number DESC LIMIT 200`,
        [s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  // Stage 2B: outstanding per customer. Balance = posted invoices minus receipts. A negative balance is an
  // advance that is not yet matched to an invoice (invoices post in Stage 3).
  {
    method: "GET",
    pattern: /^\/api\/v1\/customers\/outstanding$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "RECEIPT.VIEW");
      const rows = (await ctx.db.query(
        `SELECT c.customer_id, c.code, c.name, c.credit_limit::text,
                COALESCE((SELECT SUM(si.net_value) FROM sales_invoice si
                           WHERE si.company_id = c.company_id AND si.customer_id = c.customer_id AND si.status = 'POSTED'), 0)::numeric(18,2)::text AS invoiced,
                COALESCE((SELECT SUM(r.amount) FROM sales_receipt r
                           WHERE r.company_id = c.company_id AND r.customer_id = c.customer_id), 0)::numeric(18,2)::text AS received,
                COALESCE((SELECT SUM(sr.net_value) FROM sales_return sr
                           WHERE sr.company_id = c.company_id AND sr.customer_id = c.customer_id), 0)::numeric(18,2)::text AS returned
           FROM customer c WHERE c.company_id = $1 ORDER BY c.code`,
        [s.companyId],
      )).rows;
      return {
        status: 200,
        body: rows.map((r) => {
          const balance = Dec.parse(r.invoiced as string).sub(Dec.parse(r.received as string)).sub(Dec.parse(r.returned as string));
          return {
            customer_id: r.customer_id, code: r.code, name: r.name, credit_limit: r.credit_limit,
            invoiced: r.invoiced, received: r.received, returned: r.returned, balance: balance.toString(),
            is_advance: balance.cmp(Dec.zero(2)) < 0,
          };
        }),
      };
    },
  },
];
routes.push(...salesRoutes);

// Stage 3: dispatch, invoice posting on dispatch, invoice views and sales returns with credit notes.
// One dispatch posts the delivery challan, the stock issue and the invoice together, so they always agree.
const invoiceRoutes: { method: string; pattern: RegExp; handler: (ctx: Ctx, path: string) => Promise<Result> }[] = [
  {
    method: "POST",
    pattern: /^\/api\/v1\/sales-orders\/[0-9a-fA-F-]{36}\/dispatch$/,
    handler: async (ctx, path) => {
      const orderId = requireUuid(path.split("/")[4], "sales order id");
      const s = await requirePermission(ctx, "DISPATCH.CREATE");
      const b = bodyObject(ctx.body);
      const warehouse = requireUuid(b.warehouse_id, "warehouse_id");
      if (typeof b.doc_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.doc_date)) {
        throw new HttpError(400, "VALIDATION", "doc_date must be a date (YYYY-MM-DD)");
      }
      if (!Array.isArray(b.lines) || b.lines.length === 0 || b.lines.length > 50) {
        throw new HttpError(400, "VALIDATION", "a dispatch needs between 1 and 50 lines");
      }
      const lines = b.lines.map((r, i) => {
        const l = bodyObject(r);
        const lot = l.lot_no === undefined || l.lot_no === null || String(l.lot_no).trim() === "" ? null : String(l.lot_no).trim();
        if (lot !== null && lot.length > 40) throw new HttpError(400, "VALIDATION", `lines[${i + 1}].lot_no is longer than 40 characters`);
        return {
          sol: requireUuid(l.sales_order_line_id, `lines[${i + 1}].sales_order_line_id`),
          qty: requireQty(l.qty, `lines[${i + 1}].qty`),
          lot,
        };
      });
      // Point 12: packing and freight on the dispatch (optional).
      const packagesCount = b.packages_count === undefined || b.packages_count === null || b.packages_count === "" ? null : Number(b.packages_count);
      if (packagesCount !== null && (!Number.isInteger(packagesCount) || packagesCount < 0 || packagesCount > 99999)) {
        throw new HttpError(400, "VALIDATION", "packages must be a whole number, 0 or more");
      }
      const packageType = b.package_type === undefined || b.package_type === null || b.package_type === "" ? null : String(b.package_type);
      if (packageType !== null && !["BOX", "CRATE", "CONTROL", "OTHER"].includes(packageType)) {
        throw new HttpError(400, "VALIDATION", "package type must be BOX, CRATE, CONTROL or OTHER");
      }
      // Freight and packing are SERVICE items in the item master, charged at their current standard rate.
      const freightItemId = b.freight_item_id === undefined || b.freight_item_id === null || b.freight_item_id === "" ? null : requireUuid(b.freight_item_id, "freight_item_id");
      const packingItemId = b.packing_item_id === undefined || b.packing_item_id === null || b.packing_item_id === "" ? null : requireUuid(b.packing_item_id, "packing_item_id");
      let freight = b.freight_amount === undefined || b.freight_amount === null || b.freight_amount === "" ? "0" : String(b.freight_amount);
      if (!/^\d+(\.\d{1,2})?$/.test(freight)) throw new HttpError(400, "VALIDATION", "freight must be an amount with up to 2 decimals");
      if (new Set(lines.map((l) => l.sol)).size !== lines.length) {
        throw new HttpError(400, "VALIDATION", "the same order line appears twice in this dispatch");
      }
      return idempotentWrite(ctx, s, path, async (c) => {
        const order = (await c.query(
          `SELECT doc_number, status, plant_id, delivery_state_code, customer_id
             FROM sales_order WHERE sales_order_id = $1 AND company_id = $2 FOR UPDATE`,
          [orderId, s.companyId],
        )).rows[0];
        if (!order) throw new HttpError(404, "NOT_FOUND", "no sales order with that number");
        if (!["APPROVED", "PARTIALLY_COMPLETED"].includes(order.status as string)) {
          throw new HttpError(400, "BUSINESS_RULE", `only an approved order can be dispatched; this order is ${order.status}`);
        }
        const plant = await warehouseFor(c, s.companyId, warehouse, "FINISHED", "warehouse_id");
        if (plant !== order.plant_id) throw new HttpError(400, "BUSINESS_RULE", "the store is in a different plant from the order");
        // Rates come from the service items as they stand today.
        const serviceRate = async (id: string | null, label: string): Promise<string | null> => {
          if (id === null) return null;
          const row = (await c.query(
            `SELECT i.standard_rate::text AS r FROM item i JOIN item_category c ON c.category_id = i.category_id
              WHERE i.item_id = $1 AND i.company_id = $2 AND c.item_class = 'SERVICE' AND i.is_active`,
            [id, s.companyId])).rows[0];
          if (!row) throw new HttpError(400, "VALIDATION", `${label} must be an active service item in the item master`);
          if (row.r === null) throw new HttpError(400, "BUSINESS_RULE", `${label} has no standard rate in the item master; set it first`);
          return row.r as string;
        };
        const freightRate = await serviceRate(freightItemId, "freight item");
        if (freightRate !== null) freight = freightRate;
        const packingRate = await serviceRate(packingItemId, "packing item");
        const packingAmount = packingRate !== null && packagesCount !== null
          ? Dec.parse(packingRate).mul(Dec.parse(String(packagesCount))).toString() : "0";
        const today = (await c.query(`SELECT CURRENT_DATE::text AS d`)).rows[0].d as string;
        if (b.doc_date > today) throw new HttpError(400, "VALIDATION", "the dispatch date cannot be in the future");
        const fyRow = (await c.query(
          `SELECT fy_id FROM financial_year WHERE company_id = $1 AND $2::date BETWEEN start_date AND end_date`,
          [s.companyId, b.doc_date],
        )).rows[0];
        if (!fyRow) throw new HttpError(400, "VALIDATION", `no financial year covers ${b.doc_date}; add one in Masters`);
        const fy = fyRow.fy_id as string;
        const co = (await c.query(`SELECT state_code, rounding_mode FROM company WHERE company_id = $1`, [s.companyId])).rows[0];

        // Each line must still have that quantity open on the order. Rows are locked so two dispatches cannot both pass.
        const planned: {
          sales_order_line_id: string; item_id: string; qty: string; rate: string; discount_pct: string;
          tax_rate_pct: string; item_code: string; hsn_code: string | null;
        }[] = [];
        for (const [i, l] of lines.entries()) {
          const sol = (await c.query(
            `SELECT sol.sales_order_line_id, sol.item_id, sol.ordered_qty::text, sol.dispatched_qty::text, sol.rate::text,
                    sol.discount_pct::text, sol.tax_rate_pct::text, sol.allocated_qty::text AS allocated_qty,
                    so.plant_id, i.code AS item_code, i.hsn_code
               FROM sales_order_line sol JOIN item i ON i.item_id = sol.item_id
               JOIN sales_order so ON so.sales_order_id = sol.sales_order_id
              WHERE sol.sales_order_line_id = $1 AND sol.sales_order_id = $2 FOR UPDATE OF sol`,
            [l.sol, orderId],
          )).rows[0];
          if (!sol) throw new HttpError(400, "REFERENCE", `line ${i + 1} is not on this order`);
          const open = Dec.parse(sol.ordered_qty as string).sub(Dec.parse(sol.dispatched_qty as string));
          if (Dec.parse(l.qty).cmp(open) > 0) {
            throw new HttpError(400, "BUSINESS_RULE", `only ${open.toString()} of ${sol.item_code} can still be dispatched on ${order.doc_number}`);
          }
          // Stock allocated to other order lines is held for them; this line can take the rest of the finished stock.
          const freeNow = (await c.query(
            `SELECT COALESCE(sum(sb.on_hand_qty - sb.reserved_qty), 0)::text AS q
               FROM stock_balance sb JOIN warehouse w ON w.warehouse_id = sb.warehouse_id
              WHERE sb.company_id = $1 AND sb.plant_id = $2 AND sb.item_id = $3 AND w.kind = 'FINISHED'`,
            [s.companyId, sol.plant_id, sol.item_id])).rows[0].q as string;
          const heldForOthers = (await c.query(
            `SELECT COALESCE(sum(sol2.allocated_qty), 0)::text AS q
               FROM sales_order_line sol2 JOIN sales_order so2 ON so2.sales_order_id = sol2.sales_order_id
              WHERE so2.company_id = $1 AND so2.plant_id = $2 AND sol2.item_id = $3 AND sol2.sales_order_line_id <> $4`,
            [s.companyId, sol.plant_id, sol.item_id, sol.sales_order_line_id])).rows[0].q as string;
          let allowedHere = Dec.parse(freeNow).sub(Dec.parse(heldForOthers));
          if (allowedHere.cmp(Dec.zero(0)) < 0) allowedHere = Dec.zero(0);
          // Only when the store has the stock: a larger dispatch falls through to the stock check (R2_STOCK_SHORT).
          if (Dec.parse(l.qty).cmp(Dec.parse(freeNow)) <= 0 && Dec.parse(l.qty).cmp(allowedHere) > 0) {
            throw new HttpError(400, "BUSINESS_RULE", `only ${allowedHere.toString()} of ${sol.item_code} can go to this line: the rest is held for other orders`);
          }
          planned.push({ ...(sol as object), qty: l.qty } as (typeof planned)[number]);
        }

        // Stock leaves the finished store first; each line's cost comes from the stock ledger.
        const challanNo = (await c.query(`SELECT next_doc_number($1, $2, $3, 'DC', NULL) AS n`, [s.companyId, plant, fy])).rows[0].n as string;
        const challanId = randomUUID();
        const challanLineIds = planned.map(() => randomUUID());
        const costs: { value: string; unit: string }[] = [];
        for (let i = 0; i < planned.length; i++) {
          const p = planned[i];
          const ledgerId = (await c.query(
            `SELECT post_stock_movement($1,$2,$3,$4,'ISSUE_DISPATCH',$5,'DELIVERY_CHALLAN',$6,$7,gen_random_uuid(),NULL,$8,false,NULL)::text AS id`,
            [s.companyId, plant, warehouse, p.item_id, p.qty, challanId, challanLineIds[i], s.userId],
          )).rows[0].id as string;
          const value = (await c.query(`SELECT value_amount::text AS v FROM stock_ledger WHERE ledger_id = $1`, [ledgerId])).rows[0].v as string;
          costs.push({ value, unit: Dec.parse(value).div(Dec.parse(p.qty), 4, "HALF_UP").toString() });
        }
        const totalCost = costs.reduce((acc, x) => acc.add(Dec.parse(x.value)), Dec.zero(MONEY_SCALE));
        await c.query(
          `INSERT INTO delivery_challan (delivery_challan_id, company_id, plant_id, fy_id, doc_number, doc_date, sales_order_id,
                                         customer_id, warehouse_id, total_cost, posted_by, packages_count, package_type, freight_amount,
                                         freight_item_id, packing_item_id, packing_amount)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
          [challanId, s.companyId, plant, fy, challanNo, b.doc_date, orderId, order.customer_id, warehouse, totalCost.toString(), s.userId,
            packagesCount, packageType, freight, freightItemId, packingItemId, packingAmount],
        );
        for (let i = 0; i < planned.length; i++) {
          await c.query(
            `INSERT INTO delivery_challan_line (delivery_challan_line_id, company_id, delivery_challan_id, line_no, sales_order_line_id,
                                                item_id, qty, unit_cost, cost_value, lot_no)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
            [challanLineIds[i], s.companyId, challanId, i + 1, planned[i].sales_order_line_id, planned[i].item_id,
              planned[i].qty, costs[i].unit, costs[i].value, lines.find((x) => x.sol === planned[i].sales_order_line_id)?.lot ?? null],
          );
        }

        // The invoice is posted with the dispatch. Its figures come from the same calc rules as the order preview.
        const sameState = order.delivery_state_code === co.state_code;
        const totals = invoiceTotals(
          planned.map((p) => ({ qty: Dec.parse(p.qty), rate: Dec.parse(p.rate), discountPct: Dec.parse(p.discount_pct), taxRatePct: Dec.parse(p.tax_rate_pct) })),
          Dec.zero(MONEY_SCALE),
          co.rounding_mode as RoundingPolicy,
        );
        const splits = totals.lines.map((l, i) => gstSplit(l.taxable, Dec.parse(planned[i].tax_rate_pct), sameState));
        const cgst = splits.reduce((acc, x) => acc.add(x.cgst), Dec.zero(MONEY_SCALE));
        const sgst = splits.reduce((acc, x) => acc.add(x.sgst), Dec.zero(MONEY_SCALE));
        const igst = splits.reduce((acc, x) => acc.add(x.igst), Dec.zero(MONEY_SCALE));
        const invoiceNo = (await c.query(`SELECT next_doc_number($1, $2, $3, 'SI', NULL) AS n`, [s.companyId, plant, fy])).rows[0].n as string;
        const invoiceId = randomUUID();
        const placeOfSupply = order.delivery_state_code as string;
        await c.query(
          `INSERT INTO sales_invoice (sales_invoice_id, company_id, plant_id, fy_id, doc_number, doc_date, customer_id, status,
                                      taxable_value, tax_value, other_charges, rounding_off, net_value, posted_at, sales_order_id,
                                      delivery_challan_id, cgst, sgst, igst, place_of_supply, created_by, updated_by,
                                      packages_count, package_type, freight_amount, packing_amount)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'POSTED',$8,$9,0,$10,$11,now(),$12,$13,$14,$15,$16,$17,$18,$18,$19,$20,$21,$22)`,
          [invoiceId, s.companyId, plant, fy, invoiceNo, b.doc_date, order.customer_id,
            totals.taxable.toString(), totals.tax.toString(), totals.roundingOff.toString(), totals.net.toString(),
            orderId, challanId, cgst.toString(), sgst.toString(), igst.toString(), placeOfSupply, s.userId,
            packagesCount, packageType, freight, packingAmount],
        );
        for (let i = 0; i < planned.length; i++) {
          const t = totals.lines[i];
          const sp = splits[i];
          await c.query(
            `INSERT INTO sales_invoice_line (company_id, sales_invoice_id, line_no, sales_order_line_id, item_id, hsn_code, qty, rate,
                                             taxable_value, tax_rate_pct, tax_value, line_total, cgst, sgst, igst)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
            [s.companyId, invoiceId, i + 1, planned[i].sales_order_line_id, planned[i].item_id, planned[i].hsn_code,
              planned[i].qty, planned[i].rate, t.taxable.toString(), planned[i].tax_rate_pct, t.tax.toString(), t.total.toString(),
              sp.cgst.toString(), sp.sgst.toString(), sp.igst.toString()],
          );
          await c.query(
            `UPDATE sales_order_line SET dispatched_qty = dispatched_qty + $2, invoiced_qty = invoiced_qty + $2,
                    allocated_qty = GREATEST(0, allocated_qty - $2) WHERE sales_order_line_id = $1`,
            [planned[i].sales_order_line_id, planned[i].qty],
          );
        }

        // The order is completed when every line is dispatched in full, otherwise it stays partly complete.
        const open = (await c.query(
          `SELECT COUNT(*)::int AS n FROM sales_order_line WHERE sales_order_id = $1 AND dispatched_qty < ordered_qty`, [orderId],
        )).rows[0].n as number;
        const orderStatus = open === 0 ? "COMPLETED" : "PARTIALLY_COMPLETED";
        await c.query(`UPDATE sales_order SET status = $2, updated_by = $3, updated_at = now() WHERE sales_order_id = $1`,
          [orderId, orderStatus, s.userId]);

        return {
          status: 201,
          body: {
            delivery_challan_id: challanId, challan_number: challanNo,
            sales_invoice_id: invoiceId, invoice_number: invoiceNo,
            taxable_value: totals.taxable.toString(), tax_value: totals.tax.toString(),
            rounding_off: totals.roundingOff.toString(), net_value: totals.net.toString(),
            order_status: orderStatus,
          },
        };
      });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/sales-invoices$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "INVOICE.VIEW");
      const rows = (await ctx.db.query(
        `SELECT si.sales_invoice_id, si.doc_number, si.doc_date, si.status, si.net_value::text, c.code AS customer_code,
                so.doc_number AS order_number, si.packages_count, si.package_type, si.freight_amount::text AS freight_amount, si.packing_amount::text AS packing_amount
           FROM sales_invoice si
           JOIN customer c ON c.customer_id = si.customer_id
           LEFT JOIN sales_order so ON so.sales_order_id = si.sales_order_id
          WHERE si.company_id = $1 ORDER BY si.doc_date DESC, si.doc_number DESC LIMIT 200`,
        [s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/sales-invoices\/[0-9a-fA-F-]{36}$/,
    handler: async (ctx, path) => {
      const id = requireUuid(path.split("/")[4], "sales invoice id");
      const s = await requirePermission(ctx, "INVOICE.VIEW");
      const head = (await ctx.db.query(
        `SELECT si.sales_invoice_id, si.plant_id, si.doc_number, si.doc_date, si.status, si.place_of_supply, si.taxable_value::text,
                si.packages_count, si.package_type, si.freight_amount::text AS freight_amount, si.packing_amount::text AS packing_amount,
                si.cgst::text, si.sgst::text, si.igst::text, si.tax_value::text, si.rounding_off::text, si.net_value::text,
                si.posted_at, c.code AS customer_code, c.name AS customer_name, c.gstin AS customer_gstin,
                so.doc_number AS order_number, dc.doc_number AS challan_number,
                co.name AS company_name, co.gstin AS company_gstin,
                p.name AS plant_name, p.address AS plant_address
           FROM sales_invoice si
           JOIN company co ON co.company_id = si.company_id
           JOIN plant p ON p.plant_id = si.plant_id
           JOIN customer c ON c.customer_id = si.customer_id
           LEFT JOIN sales_order so ON so.sales_order_id = si.sales_order_id
           LEFT JOIN delivery_challan dc ON dc.delivery_challan_id = si.delivery_challan_id
          WHERE si.sales_invoice_id = $1 AND si.company_id = $2`,
        [id, s.companyId],
      )).rows[0];
      if (!head) throw new HttpError(404, "NOT_FOUND", "no invoice with that number");
      const lines = (await ctx.db.query(
        `SELECT sil.sales_invoice_line_id, sil.line_no, i.code AS item_code, sil.hsn_code, sil.qty::text, sil.rate::text,
                sil.taxable_value::text, sil.tax_rate_pct::text, sil.tax_value::text, sil.cgst::text, sil.sgst::text,
                sil.igst::text, sil.line_total::text,
                (SELECT string_agg(dcl.lot_no, ', ' ORDER BY dcl.line_no) FROM delivery_challan_line dcl
                  WHERE dcl.delivery_challan_id = (SELECT si.delivery_challan_id FROM sales_invoice si WHERE si.sales_invoice_id = sil.sales_invoice_id)
                    AND dcl.sales_order_line_id = sil.sales_order_line_id AND dcl.lot_no IS NOT NULL) AS lot_no,
                COALESCE((SELECT SUM(srl.qty) FROM sales_return_line srl WHERE srl.sales_invoice_line_id = sil.sales_invoice_line_id), 0)::text AS returned_qty
           FROM sales_invoice_line sil JOIN item i ON i.item_id = sil.item_id
          WHERE sil.sales_invoice_id = $1 ORDER BY sil.line_no`,
        [id],
      )).rows;
      const returns = (await ctx.db.query(
        `SELECT sales_return_id, doc_number, doc_date, net_value::text FROM sales_return WHERE sales_invoice_id = $1 ORDER BY doc_date, doc_number`,
        [id],
      )).rows;
      return { status: 200, body: { ...head, lines, returns } };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/sales-invoices\/[0-9a-fA-F-]{36}\/returns$/,
    handler: async (ctx, path) => {
      const invoiceId = requireUuid(path.split("/")[4], "sales invoice id");
      const s = await requirePermission(ctx, "SALES_RETURN.CREATE");
      const b = bodyObject(ctx.body);
      const warehouse = requireUuid(b.warehouse_id, "warehouse_id");
      if (typeof b.doc_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.doc_date)) {
        throw new HttpError(400, "VALIDATION", "doc_date must be a date (YYYY-MM-DD)");
      }
      if (!Array.isArray(b.lines) || b.lines.length === 0 || b.lines.length > 50) {
        throw new HttpError(400, "VALIDATION", "a return needs between 1 and 50 lines");
      }
      const lines = b.lines.map((r, i) => {
        const l = bodyObject(r);
        return {
          sil: requireUuid(l.sales_invoice_line_id, `lines[${i + 1}].sales_invoice_line_id`),
          qty: requireQty(l.qty, `lines[${i + 1}].qty`),
        };
      });
      if (new Set(lines.map((l) => l.sil)).size !== lines.length) {
        throw new HttpError(400, "VALIDATION", "the same invoice line appears twice in this return");
      }
      return idempotentWrite(ctx, s, path, async (c) => {
        const inv = (await c.query(
          `SELECT doc_number, status, plant_id, fy_id, customer_id, place_of_supply, taxable_value::text, rounding_off::text
             FROM sales_invoice WHERE sales_invoice_id = $1 AND company_id = $2 FOR UPDATE`,
          [invoiceId, s.companyId],
        )).rows[0];
        if (!inv) throw new HttpError(404, "NOT_FOUND", "no invoice with that number");
        if (inv.status !== "POSTED") throw new HttpError(400, "BUSINESS_RULE", `only a posted invoice can be returned; this one is ${inv.status}`);
        const plant = await warehouseFor(c, s.companyId, warehouse, "FINISHED", "warehouse_id");
        if (plant !== inv.plant_id) throw new HttpError(400, "BUSINESS_RULE", "the store is in a different plant from the invoice");
        const today = (await c.query(`SELECT CURRENT_DATE::text AS d`)).rows[0].d as string;
        if (b.doc_date > today) throw new HttpError(400, "VALIDATION", "the return date cannot be in the future");
        const fyRow = (await c.query(
          `SELECT fy_id FROM financial_year WHERE company_id = $1 AND $2::date BETWEEN start_date AND end_date`,
          [s.companyId, b.doc_date],
        )).rows[0];
        if (!fyRow) throw new HttpError(400, "VALIDATION", `no financial year covers ${b.doc_date}; add one in Masters`);
        const fy = fyRow.fy_id as string;
        const co = (await c.query(`SELECT state_code, rounding_mode FROM company WHERE company_id = $1`, [s.companyId])).rows[0];
        const sameState = inv.place_of_supply === co.state_code;

        // Work out each returned line: quantity still returnable, value, GST and the stock cost it goes back in at.
        const planned: {
          sil: string; item_id: string; qty: string; taxable: Dec; tax: Dec; split: ReturnType<typeof gstSplit>;
          unit: string; sol: string;
        }[] = [];
        for (const [i, l] of lines.entries()) {
          const sil = (await c.query(
            `SELECT sil.sales_invoice_line_id, sil.sales_order_line_id, sil.item_id, sil.qty::text, sil.rate::text,
                    sil.tax_rate_pct::text, i.code AS item_code
               FROM sales_invoice_line sil JOIN item i ON i.item_id = sil.item_id
              WHERE sil.sales_invoice_line_id = $1 AND sil.sales_invoice_id = $2 FOR UPDATE OF sil`,
            [l.sil, invoiceId],
          )).rows[0];
          if (!sil) throw new HttpError(400, "REFERENCE", `line ${i + 1} is not on this invoice`);
          const returned = (await c.query(
            `SELECT COALESCE(SUM(qty), 0)::text AS q FROM sales_return_line WHERE sales_invoice_line_id = $1`, [l.sil],
          )).rows[0].q as string;
          const left = Dec.parse(sil.qty as string).sub(Dec.parse(returned));
          if (Dec.parse(l.qty).cmp(left) > 0) {
            throw new HttpError(400, "BUSINESS_RULE", `only ${left.toString()} of ${sil.item_code} can still be returned from invoice ${inv.doc_number}`);
          }
          const disc = (await c.query(`SELECT discount_pct::text AS d FROM sales_order_line WHERE sales_order_line_id = $1`,
            [sil.sales_order_line_id])).rows[0].d as string;
          const taxable = lineValue(Dec.parse(l.qty), Dec.parse(sil.rate as string), Dec.parse(disc));
          const tax = taxValue(taxable, Dec.parse(sil.tax_rate_pct as string));
          // Stock goes back at the average cost the goods left at on the order's challans.
          const cost = (await c.query(
            `SELECT COALESCE(SUM(cost_value), 0)::text AS v, COALESCE(SUM(qty), 0)::text AS q
               FROM delivery_challan_line WHERE sales_order_line_id = $1`, [sil.sales_order_line_id],
          )).rows[0];
          const unit = Dec.parse(cost.q as string).cmp(Dec.zero(0)) === 0 ? "0" : Dec.parse(cost.v as string).div(Dec.parse(cost.q as string), 4, "HALF_UP").toString();
          planned.push({
            sil: sil.sales_invoice_line_id as string, item_id: sil.item_id as string, qty: l.qty,
            taxable, tax, split: gstSplit(taxable, Dec.parse(sil.tax_rate_pct as string), sameState), unit,
            sol: sil.sales_order_line_id as string,
          });
        }

        // Rounding follows the invoice: the returns together reverse the invoice's round-off exactly.
        const taxableNow = planned.reduce((acc, p) => acc.add(p.taxable), Dec.zero(MONEY_SCALE));
        const prior = (await c.query(
          `SELECT COALESCE(SUM(taxable_value), 0)::text AS t, COALESCE(SUM(rounding_off), 0)::text AS r
             FROM sales_return WHERE sales_invoice_id = $1`, [invoiceId],
        )).rows[0];
        const invTaxable = Dec.parse(inv.taxable_value as string);
        const invRounding = Dec.parse(inv.rounding_off as string);
        const cumulativeTaxable = Dec.parse(prior.t as string).add(taxableNow);
        const roundingTarget = invTaxable.cmp(Dec.zero(0)) === 0
          ? Dec.zero(MONEY_SCALE)
          : invRounding.mul(cumulativeTaxable).div(invTaxable, MONEY_SCALE, "HALF_UP");
        const roundingOff = roundingTarget.sub(Dec.parse(prior.r as string)).roundTo(MONEY_SCALE);

        const taxTotal = planned.reduce((acc, p) => acc.add(p.tax), Dec.zero(MONEY_SCALE));
        const cgst = planned.reduce((acc, p) => acc.add(p.split.cgst), Dec.zero(MONEY_SCALE));
        const sgst = planned.reduce((acc, p) => acc.add(p.split.sgst), Dec.zero(MONEY_SCALE));
        const igst = planned.reduce((acc, p) => acc.add(p.split.igst), Dec.zero(MONEY_SCALE));
        const net = taxableNow.add(taxTotal).add(roundingOff);

        const docNo = (await c.query(`SELECT next_doc_number($1, $2, $3, 'CN', NULL) AS n`, [s.companyId, plant, fy])).rows[0].n as string;
        const returnId = randomUUID();
        const lineIds = planned.map(() => randomUUID());
        const costValues: string[] = [];
        for (let i = 0; i < planned.length; i++) {
          const p = planned[i];
          const ledgerId = (await c.query(
            `SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RETURN_IN',$5,'SALES_RETURN',$6,$7,gen_random_uuid(),$8,$9,false,NULL)::text AS id`,
            [s.companyId, plant, warehouse, p.item_id, p.qty, returnId, lineIds[i], p.unit, s.userId],
          )).rows[0].id as string;
          costValues.push((await c.query(`SELECT value_amount::text AS v FROM stock_ledger WHERE ledger_id = $1`, [ledgerId])).rows[0].v as string);
        }
        await c.query(
          `INSERT INTO sales_return (sales_return_id, company_id, plant_id, fy_id, doc_number, doc_date, sales_invoice_id, customer_id,
                                     warehouse_id, taxable_value, tax_value, cgst, sgst, igst, rounding_off, net_value, posted_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
          [returnId, s.companyId, plant, fy, docNo, b.doc_date, invoiceId, inv.customer_id, warehouse,
            taxableNow.toString(), taxTotal.toString(), cgst.toString(), sgst.toString(), igst.toString(),
            roundingOff.toString(), net.toString(), s.userId],
        );
        for (let i = 0; i < planned.length; i++) {
          const p = planned[i];
          await c.query(
            `INSERT INTO sales_return_line (company_id, sales_return_id, line_no, sales_invoice_line_id, item_id, qty,
                                            taxable_value, tax_value, cgst, sgst, igst, unit_cost, cost_value)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
            [s.companyId, returnId, i + 1, p.sil, p.item_id, p.qty, p.taxable.toString(), p.tax.toString(),
              p.split.cgst.toString(), p.split.sgst.toString(), p.split.igst.toString(), p.unit, costValues[i]],
          );
        }
        return {
          status: 201,
          body: {
            sales_return_id: returnId, doc_number: docNo, sales_invoice_id: invoiceId,
            taxable_value: taxableNow.toString(), tax_value: taxTotal.toString(),
            rounding_off: roundingOff.toString(), net_value: net.toString(),
          },
        };
      });
    },
  },
];
routes.push(...invoiceRoutes);

function salesNextStep(status: string): string {
  switch (status) {
    case "DRAFT": return "Approve (a different user from the creator)";
    case "APPROVED": return "Dispatch against this order (Stage 3)";
    case "PARTIALLY_COMPLETED": return "Balance to be dispatched";
    case "CLOSED": return "Closed";
    case "CANCELLED": return "Cancelled";
    default: return status;
  }
}

// Goods receipt (inward) and the supplier document checklist (Stage 2, D1). Stock is posted at the
// received quantity and the receipt rate. Posted receipts are append-only.
const SUPPLIER_DOC_CODES = ["INVOICE", "EWAY_BILL", "DELIVERY_CHALLAN", "TEST_CERTIFICATE",
  "MILL_CERTIFICATE", "COUNTRY_OF_ORIGIN", "PACKING_LIST", "OTHER"];

function parseReceiptLines(raw: unknown): { item_id: string; qty: string; unit_rate: string }[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 50) {
    throw new HttpError(400, "VALIDATION", "a goods receipt needs between 1 and 50 lines");
  }
  return raw.map((r, i) => {
    const l = bodyObject(r);
    const where = `lines[${i + 1}]`;
    const item_id = requireUuid(l.item_id, `${where}.item_id`);
    const qty = requireQty(l.qty, `${where}.qty`);
    if (typeof l.unit_rate !== "string" || !/^\d{1,12}(\.\d{1,4})?$/.test(l.unit_rate)) {
      throw new HttpError(400, "VALIDATION", `${where}.unit_rate must be a rate with up to 4 decimals`);
    }
    return { item_id, qty, unit_rate: l.unit_rate };
  });
}

const goodsRoutes: { method: string; pattern: RegExp; handler: (ctx: Ctx, path: string) => Promise<Result> }[] = [
  {
    method: "GET",
    pattern: /^\/api\/v1\/suppliers\/[0-9a-fA-F-]{36}\/document-rules$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "SUPPLIER.VIEW");
      const supplier = requireUuid(path.split("/")[4], "supplier id");
      const rows = (await ctx.db.query(
        `SELECT doc_code, is_required FROM supplier_document_rule WHERE company_id = $1 AND supplier_id = $2 ORDER BY doc_code`,
        [s.companyId, supplier],
      )).rows;
      return { status: 200, body: { supplier_id: supplier, codes: SUPPLIER_DOC_CODES, rules: rows } };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/suppliers\/[0-9a-fA-F-]{36}\/document-rules$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "SUPPLIER.EDIT");
      const supplier = requireUuid(path.split("/")[4], "supplier id");
      const b = bodyObject(ctx.body);
      if (!Array.isArray(b.rules)) throw new HttpError(400, "VALIDATION", "rules must be a list");
      const rules = b.rules.map((r) => {
        const x = bodyObject(r);
        if (typeof x.doc_code !== "string" || !SUPPLIER_DOC_CODES.includes(x.doc_code)) {
          throw new HttpError(400, "VALIDATION", "doc_code is not a known document type");
        }
        if (typeof x.is_required !== "boolean") throw new HttpError(400, "VALIDATION", "is_required must be true or false");
        return { doc_code: x.doc_code, is_required: x.is_required };
      });
      return idempotentWrite(ctx, s, path, async (c) => {
        await requireSameCompany(c, "supplier", "supplier_id", supplier, s.companyId, "supplier_id");
        for (const r of rules) {
          await c.query(
            `INSERT INTO supplier_document_rule (company_id, supplier_id, doc_code, is_required, set_by)
             VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (supplier_id, doc_code) DO UPDATE SET is_required = EXCLUDED.is_required,
                                                              set_by = EXCLUDED.set_by, set_at = now()`,
            [s.companyId, supplier, r.doc_code, r.is_required, s.userId],
          );
        }
        return { status: 200, body: { supplier_id: supplier, saved: rules.length } };
      });
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/goods-receipts$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "GOODS_RECEIPT.VIEW");
      const rows = (await ctx.db.query(
        `SELECT g.goods_receipt_id, g.doc_number, g.doc_date, g.total_value, g.supplier_invoice_no, g.supplier_id, sp.code AS supplier_code
           FROM goods_receipt g JOIN supplier sp ON sp.supplier_id = g.supplier_id
          WHERE g.company_id = $1 ORDER BY g.doc_date DESC, g.doc_number DESC LIMIT 200`,
        [s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/goods-receipts\/[0-9a-fA-F-]{36}$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "GOODS_RECEIPT.VIEW");
      const id = requireUuid(path.split("/")[4], "goods receipt id");
      const head = (await ctx.db.query(
        `SELECT goods_receipt_id, doc_number, doc_date, supplier_id, warehouse_id, supplier_invoice_no,
                supplier_invoice_date, total_value::text, posted_at
           FROM goods_receipt WHERE goods_receipt_id = $1 AND company_id = $2`, [id, s.companyId],
      )).rows[0];
      if (!head) throw new HttpError(404, "NOT_FOUND", "goods receipt not found");
      const lines = (await ctx.db.query(
        `SELECT line_no, item_id, qty::text, unit_rate::text, line_value::text
           FROM goods_receipt_line WHERE goods_receipt_id = $1 ORDER BY line_no`, [id],
      )).rows;
      const documents = (await ctx.db.query(
        `SELECT doc_code FROM goods_receipt_document WHERE goods_receipt_id = $1 ORDER BY doc_code`, [id],
      )).rows.map((r) => r.doc_code);
      return { status: 200, body: { ...head, lines, documents } };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/goods-receipts$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "GOODS_RECEIPT.CREATE");
      const b = bodyObject(ctx.body);
      const supplier = requireUuid(b.supplier_id, "supplier_id");
      const warehouse = requireUuid(b.warehouse_id, "warehouse_id");
      if (typeof b.doc_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.doc_date)) {
        throw new HttpError(400, "VALIDATION", "doc_date must be a date (YYYY-MM-DD)");
      }
      const supplierInvoiceDate = b.supplier_invoice_date === undefined || b.supplier_invoice_date === ""
        ? null : String(b.supplier_invoice_date);
      if (supplierInvoiceDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(supplierInvoiceDate)) {
        throw new HttpError(400, "VALIDATION", "supplier_invoice_date must be a date (YYYY-MM-DD)");
      }
      const invoiceNo = typeof b.supplier_invoice_no === "string" && b.supplier_invoice_no.trim() !== ""
        ? b.supplier_invoice_no.trim() : null;
      const docs = Array.isArray(b.documents) ? b.documents : [];
      for (const d of docs) {
        if (typeof d !== "string" || !SUPPLIER_DOC_CODES.includes(d)) {
          throw new HttpError(400, "VALIDATION", "documents must be known document types");
        }
      }
      const lines = parseReceiptLines(b.lines);
      const poId = b.purchase_order_id === undefined || b.purchase_order_id === null || b.purchase_order_id === ""
        ? null : requireUuid(b.purchase_order_id, "purchase_order_id");
      return idempotentWrite(ctx, s, path, async (c) => {
        await requireSameCompany(c, "supplier", "supplier_id", supplier, s.companyId, "supplier_id");
        // The financial year comes from the receipt date, so the year and the document number always agree.
        const fyRow = (await c.query(
          `SELECT fy_id, code FROM financial_year WHERE company_id = $1 AND $2::date BETWEEN start_date AND end_date`,
          [s.companyId, b.doc_date],
        )).rows[0];
        if (!fyRow) throw new HttpError(400, "VALIDATION", `no financial year covers ${b.doc_date}; add one in Masters`);
        const fy = fyRow.fy_id as string;
        const plant = await warehouseFor(c, s.companyId, warehouse, "RAW", "warehouse_id");
        // Controls at entry (Stage 2A): no future dates, no repeated supplier invoice, and a confirmation for a large rate change.
        const today = (await c.query(`SELECT CURRENT_DATE::text AS d`)).rows[0].d as string;
        if (b.doc_date > today) throw new HttpError(400, "VALIDATION", "the receipt date cannot be in the future");
        if (supplierInvoiceDate !== null && supplierInvoiceDate > today) {
          throw new HttpError(400, "VALIDATION", "the supplier invoice date cannot be in the future");
        }
        if (invoiceNo !== null) {
          const dup = (await c.query(
            `SELECT doc_number FROM goods_receipt WHERE company_id = $1 AND supplier_id = $2 AND lower(btrim(supplier_invoice_no)) = lower(btrim($3)) LIMIT 1`,
            [s.companyId, supplier, invoiceNo],
          )).rows[0];
          if (dup) throw new HttpError(409, "DUPLICATE", `supplier invoice ${invoiceNo} was already received on ${dup.doc_number}`);
        }
        const alertPct = Number((await c.query(`SELECT rate_alert_pct::text AS p FROM company WHERE company_id = $1`, [s.companyId])).rows[0].p);
        const changed: string[] = [];
        for (const l of lines) {
          const last = (await c.query(
            `SELECT gl.unit_rate::text AS r FROM goods_receipt_line gl JOIN goods_receipt g ON g.goods_receipt_id = gl.goods_receipt_id
              WHERE g.company_id = $1 AND g.supplier_id = $2 AND gl.item_id = $3 ORDER BY g.posted_at DESC, gl.line_no DESC LIMIT 1`,
            [s.companyId, supplier, l.item_id],
          )).rows[0];
          const prev = last ? Number(last.r) : 0;
          const now = Number(l.unit_rate);
          if (prev > 0 && Math.abs(now - prev) / prev * 100 > alertPct) {
            const code = (await c.query(`SELECT code FROM item WHERE item_id = $1`, [l.item_id])).rows[0].code as string;
            changed.push(`${code} ${prev} → ${now}`);
          }
        }
        if (changed.length > 0 && b.rate_alert_acknowledged !== true) {
          throw new HttpError(409, "RATE_ALERT",
            `the rate has moved more than ${alertPct}% from the last receipt from this supplier (${changed.join("; ")}). Confirm the new rate to post.`);
        }
        for (const l of lines) await requireSameCompany(c, "item", "item_id", l.item_id, s.companyId, "item");

        // Every document the supplier requires must be ticked before the receipt can post.
        const required = (await c.query(
          `SELECT doc_code FROM supplier_document_rule WHERE supplier_id = $1 AND company_id = $2 AND is_required ORDER BY doc_code`,
          [supplier, s.companyId],
        )).rows.map((r) => r.doc_code as string);
        const missing = required.filter((code) => !docs.includes(code));
        if (missing.length) {
          throw new HttpError(400, "BUSINESS_RULE", `Documents not received from this supplier: ${missing.join(", ")}`);
        }

        // The receipt and its lines are append-only, so every id and value is settled before they are written.
        // Stock is posted first at the receipt rate; the stock ledger value is what the receipt stores.
        const docNo = (await c.query(`SELECT next_doc_number($1, $2, $3, 'GR', NULL) AS n`, [s.companyId, plant, fy])).rows[0].n as string;
        // Receipt against an approved purchase order (Stage 2): same supplier and plant, and no more than is still open.
        const poLineIds: (string | null)[] = lines.map(() => null);
        if (poId !== null) {
          const po = (await c.query(
            `SELECT doc_number, supplier_id, plant_id, status FROM purchase_order WHERE purchase_order_id = $1 AND company_id = $2 FOR UPDATE`,
            [poId, s.companyId],
          )).rows[0];
          if (!po) throw new HttpError(404, "NOT_FOUND", "purchase order not found in this company");
          if (po.supplier_id !== supplier) throw new HttpError(400, "BUSINESS_RULE", `purchase order ${po.doc_number} is for a different supplier`);
          if (po.plant_id !== plant) throw new HttpError(400, "BUSINESS_RULE", `purchase order ${po.doc_number} is for a different plant`);
          if (po.status !== "APPROVED") {
            throw new HttpError(400, "BUSINESS_RULE", `purchase order ${po.doc_number} is ${po.status}; only an approved order can be received against`);
          }
          for (let i = 0; i < lines.length; i++) {
            const l = lines[i];
            const open = (await c.query(
              `SELECT pol.purchase_order_line_id, pol.qty::text AS ordered,
                      COALESCE((SELECT SUM(gl.qty) FROM goods_receipt_line gl WHERE gl.purchase_order_line_id = pol.purchase_order_line_id), 0)::text AS received
                 FROM purchase_order_line pol WHERE pol.purchase_order_id = $1 AND pol.item_id = $2 ORDER BY pol.line_no`,
              [poId, l.item_id],
            )).rows;
            if (open.length === 0) throw new HttpError(400, "BUSINESS_RULE", `this item is not on purchase order ${po.doc_number}`);
            const remaining = open.map((r) => ({
              id: r.purchase_order_line_id as string,
              left: Dec.parse(r.ordered as string).sub(Dec.parse(r.received as string)),
            }));
            const totalLeft = remaining.reduce((acc, r) => acc.add(r.left), Dec.zero(3));
            if (Dec.parse(l.qty).cmp(totalLeft) > 0) {
              const code = (await c.query(`SELECT code FROM item WHERE item_id = $1`, [l.item_id])).rows[0].code as string;
              throw new HttpError(400, "BUSINESS_RULE",
                `only ${totalLeft.toString()} of ${code} can still be received against purchase order ${po.doc_number}`);
            }
            const target = remaining.find((r) => r.left.cmp(Dec.parse(l.qty)) >= 0)
              ?? remaining.find((r) => r.left.cmp(Dec.zero(3)) > 0);
            poLineIds[i] = target!.id;
          }
        }
        const receiptId = randomUUID();
        const lineIds = lines.map(() => randomUUID());
        // Point 11: each line goes to the store of its material category: FINISHED to the FG store,
        // SEMI_FINISHED to the semi-FG store (WIP), everything else to the raw store. If the plant has no such store,
        // the receipt's own warehouse is used.
        const classes = (await c.query(
          `SELECT i.item_id, ic.item_class FROM item i JOIN item_category ic ON ic.category_id = i.category_id
           WHERE i.item_id = ANY($1::uuid[])`,
          [lines.map((l) => l.item_id)],
        )).rows as { item_id: string; item_class: string }[];
        const classOf = new Map(classes.map((r) => [r.item_id, r.item_class]));
        const storeKind = (cls: string | undefined) => (cls === "FINISHED" ? "FINISHED" : cls === "SEMI_FINISHED" ? "WIP" : "RAW");
        const storesByKind = new Map<string, string>();
        for (const w of (await c.query(
          `SELECT warehouse_id, kind FROM warehouse WHERE company_id = $1 AND plant_id = $2 AND is_active ORDER BY code`,
          [s.companyId, plant],
        )).rows as { warehouse_id: string; kind: string }[]) {
          if (!storesByKind.has(w.kind)) storesByKind.set(w.kind, w.warehouse_id);
        }
        const lineWarehouses = lines.map((l) => storesByKind.get(storeKind(classOf.get(l.item_id))) ?? warehouse);
        const values: string[] = [];
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i];
          const ledgerId = (await c.query(
            `SELECT post_stock_movement($1,$2,$3,$4,'RECEIPT_RM',$5,'GOODS_RECEIPT',$6,$7,gen_random_uuid(),$8,$9,false,NULL)::text AS id`,
            [s.companyId, plant, lineWarehouses[i], l.item_id, l.qty, receiptId, lineIds[i], l.unit_rate, s.userId],
          )).rows[0].id as string;
          values.push((await c.query(`SELECT value_amount::text AS v FROM stock_ledger WHERE ledger_id = $1`, [ledgerId])).rows[0].v as string);
        }
        const total = values.reduce((acc, v) => acc.add(Dec.parse(v)), Dec.zero(MONEY_SCALE));
        await c.query(
          `INSERT INTO goods_receipt (goods_receipt_id, company_id, plant_id, fy_id, doc_number, doc_date, supplier_id, warehouse_id,
                                      supplier_invoice_no, supplier_invoice_date, total_value, posted_by, rate_alert_acknowledged, purchase_order_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [receiptId, s.companyId, plant, fy, docNo, b.doc_date, supplier, warehouse, invoiceNo, supplierInvoiceDate,
            total.toString(), s.userId, changed.length > 0, poId],
        );
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i];
          await c.query(
            `INSERT INTO goods_receipt_line (goods_receipt_line_id, goods_receipt_id, line_no, item_id, qty, unit_rate, line_value, purchase_order_line_id, warehouse_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [lineIds[i], receiptId, i + 1, l.item_id, l.qty, l.unit_rate, values[i], poLineIds[i], lineWarehouses[i]],
          );
        }
        for (const d of [...new Set(docs as string[])]) {
          await c.query(`INSERT INTO goods_receipt_document (goods_receipt_id, doc_code) VALUES ($1,$2)`, [receiptId, d]);
        }
        // Read back in a separate statement: rows written in this statement are not visible to it.
        const saved = (await c.query(
          `SELECT goods_receipt_id, doc_number, total_value::text FROM goods_receipt WHERE goods_receipt_id = $1`, [receiptId],
        )).rows[0];
        return { status: 201, body: { ...saved, status: "POSTED" } };
      });
    },
  },
  // Reverse a goods receipt (031). Only receipts whose goods are all still in stock can be reversed.
  {
    method: "POST",
    pattern: /^\/api\/v1\/goods-receipts\/[0-9a-fA-F-]{36}\/reverse$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "GOODS_RECEIPT.REVERSE");
      const receiptId = requireUuid(path.split("/")[4], "goods receipt id");
      const b = bodyObject(ctx.body);
      if (typeof b.doc_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.doc_date)) {
        throw new HttpError(400, "VALIDATION", "doc_date must be a date (YYYY-MM-DD)");
      }
      return idempotentWrite(ctx, s, path, async (c) => {
        const head = (await c.query(
          `SELECT goods_receipt_id, plant_id, fy_id, warehouse_id FROM goods_receipt WHERE goods_receipt_id = $1 AND company_id = $2`,
          [receiptId, s.companyId],
        )).rows[0];
        if (!head) throw new HttpError(404, "NOT_FOUND", "goods receipt not found");
        const done = (await c.query(`SELECT doc_number FROM goods_receipt_reversal WHERE goods_receipt_id = $1`, [receiptId])).rows[0];
        if (done) throw new HttpError(409, "DUPLICATE", `this receipt was already reversed by ${done.doc_number}`);

        const docNo = (await c.query(`SELECT next_doc_number($1, $2, $3, 'GRR', NULL) AS n`, [s.companyId, head.plant_id, head.fy_id])).rows[0].n as string;
        const reversalId = randomUUID();
        const lines = (await c.query(
          `SELECT goods_receipt_line_id, item_id, qty::text, COALESCE(warehouse_id, $2::uuid) AS warehouse_id FROM goods_receipt_line WHERE goods_receipt_id = $1 ORDER BY line_no`,
          [receiptId, head.warehouse_id],
        )).rows as { goods_receipt_line_id: string; item_id: string; qty: string; warehouse_id: string }[];

        const posted: { line: string; ledger: number; value: string }[] = [];
        for (const l of lines) {
          const receiptLedger = (await c.query(
            `SELECT ledger_id FROM stock_ledger WHERE source_line_id = $1 AND movement_type = 'RECEIPT_RM'`,
            [l.goods_receipt_line_id],
          )).rows[0];
          if (!receiptLedger) throw new HttpError(409, "BUSINESS_RULE", "the receipt's stock entry is missing; it cannot be reversed");
          const reversalLine = randomUUID();
          const ledgerId = (await c.query(
            `SELECT post_layer_reversal($1,$2,$3,$4,$5,$6,$7,$8,gen_random_uuid(),$9)::text AS id`,
            [s.companyId, head.plant_id, l.warehouse_id, l.item_id, l.qty, receiptLedger.ledger_id, reversalId, reversalLine, s.userId],
          )).rows[0].id as string;
          const value = (await c.query(`SELECT value_amount::text AS v FROM stock_ledger WHERE ledger_id = $1`, [ledgerId])).rows[0].v as string;
          posted.push({ line: reversalLine, ledger: Number(ledgerId), value });
        }
        const total = posted.reduce((acc, p) => acc.add(Dec.parse(p.value)), Dec.zero(MONEY_SCALE));
        await c.query(
          `INSERT INTO goods_receipt_reversal (reversal_id, company_id, goods_receipt_id, doc_number, doc_date, total_value, posted_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [reversalId, s.companyId, receiptId, docNo, b.doc_date, total.toString(), s.userId],
        );
        for (let i = 0; i < lines.length; i++) {
          await c.query(
            `INSERT INTO goods_receipt_reversal_line (reversal_line_id, reversal_id, goods_receipt_line_id, ledger_id, qty, line_value)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [posted[i].line, reversalId, lines[i].goods_receipt_line_id, posted[i].ledger, lines[i].qty, posted[i].value],
          );
        }
        const saved = (await c.query(
          `SELECT reversal_id, doc_number, total_value::text FROM goods_receipt_reversal WHERE reversal_id = $1`, [reversalId],
        )).rows[0];
        return { status: 201, body: { ...saved, goods_receipt_id: receiptId } };
      });
    },
  },
];
routes.push(...goodsRoutes);

// Bulk user creation (028). Each new account gets no usable password; the administrator issues a reset code.
const bulkUserRoutes: { method: string; pattern: RegExp; handler: (ctx: Ctx, path: string) => Promise<Result> }[] = [
  {
    method: "POST",
    pattern: /^\/api\/v1\/users\/bulk$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "USER.CREATE");
      const b = bodyObject(ctx.body);
      const prefix = typeof b.prefix === "string" && b.prefix.trim() !== "" ? b.prefix.trim() : "User";
      if (!/^[A-Za-z][A-Za-z ]{0,30}$/.test(prefix)) {
        throw new HttpError(400, "VALIDATION", "prefix may contain letters and spaces only");
      }
      const from = Number(b.from);
      const to = Number(b.to);
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from || to - from + 1 > 50) {
        throw new HttpError(400, "VALIDATION", "from and to must be whole numbers, with from ≤ to, and at most 50 users per run");
      }
      return idempotentWrite(ctx, s, path, async (c) => {
        const people = [];
        for (let n = from; n <= to; n++) {
          people.push({ username: `${prefix.toLowerCase().replace(/ /g, "")}${n}`, display_name: `${prefix} ${n}` });
        }
        const clash = (await c.query(
          `SELECT username FROM app_user WHERE company_id = $1 AND username = ANY($2)`,
          [s.companyId, people.map((p) => p.username)],
        )).rows.map((r) => r.username as string);
        if (clash.length) {
          throw new HttpError(409, "DUPLICATE", `These user names already exist: ${clash.join(", ")}`);
        }
        for (const p of people) {
          await c.query(
            `INSERT INTO app_user (company_id, username, display_name, password_hash) VALUES ($1,$2,$3,'!')`,
            [s.companyId, p.username, p.display_name],
          );
        }
        return { status: 201, body: { created: people.map((p) => p.display_name) } };
      });
    },
  },
];
routes.push(...bulkUserRoutes);

// Approval matrix settings, by section (Stage 9). Management (ADMIN.MANAGE) only.
const MATRIX_SECTIONS = ["STOCK_ADJUSTMENT", "STOCK_TRANSFER", "STOCK_COUNT", "MATERIAL_REQUEST", "PRODUCTION_ORDER"];
// Material requests go through the matrix from the start (threshold 0: every request). Admin can switch it off.
const MATRIX_ON_BY_DEFAULT = new Set(["MATERIAL_REQUEST", "PRODUCTION_ORDER"]);
routes.push({
  method: "GET",
  pattern: /^\/api\/v1\/approval-settings$/,
  handler: async (ctx) => {
    const s = await requirePermission(ctx, "ADMIN.MANAGE");
    const rows = (await ctx.db.query(
      `SELECT section, enabled, threshold_value::text AS threshold_value, levels FROM approval_setting WHERE company_id = $1`,
      [s.companyId],
    )).rows;
    const body = MATRIX_SECTIONS.map((section) => {
      const r = rows.find((x) => x.section === section);
      return r ?? { section, enabled: MATRIX_ON_BY_DEFAULT.has(section), threshold_value: "0", levels: 1 };
    });
    return { status: 200, body };
  },
});
routes.push({
  method: "PUT",
  pattern: /^\/api\/v1\/approval-settings\/[A-Z_]+$/,
  handler: async (ctx, path) => {
    const s = await requirePermission(ctx, "ADMIN.MANAGE");
    const section = path.split("/")[4];
    if (!MATRIX_SECTIONS.includes(section)) throw new HttpError(400, "VALIDATION", `unknown approval section ${section}`);
    const b = (ctx.body ?? {}) as Record<string, unknown>;
    if (typeof b.enabled !== "boolean") throw new HttpError(400, "VALIDATION", "enabled must be true or false");
    const threshold = typeof b.threshold_value === "number" ? String(b.threshold_value) : String(b.threshold_value ?? "");
    if (!/^\d{1,16}(\.\d{1,2})?$/.test(threshold)) throw new HttpError(400, "VALIDATION", "threshold_value must be an amount such as 50000 or 50000.50");
    const levels = Number(b.levels);
    if (levels !== 1 && levels !== 2) throw new HttpError(400, "VALIDATION", "levels must be 1 or 2");
    const c = await ctx.db.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.user_id', $1, true)`, [s.userId]);
      await c.query(
        `INSERT INTO approval_setting (company_id, section, enabled, threshold_value, levels, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, now())
         ON CONFLICT (company_id, section) DO UPDATE SET enabled = EXCLUDED.enabled, threshold_value = EXCLUDED.threshold_value,
           levels = EXCLUDED.levels, updated_by = EXCLUDED.updated_by, updated_at = now()`,
        [s.companyId, section, b.enabled, threshold, levels, s.userId],
      );
      await c.query(
        `INSERT INTO audit_log (company_id, user_id, action, entity_type, entity_id, reason) VALUES ($1, $2, 'UPDATE', 'approval_setting', $1, $3)`,
        [s.companyId, s.userId, `${section}: enabled=${b.enabled}, threshold=${threshold}, levels=${levels}`],
      );
      await c.query("COMMIT");
    } catch (err) {
      await c.query("ROLLBACK");
      throw err;
    } finally {
      c.release();
    }
    const row = (await ctx.db.query(
      `SELECT section, enabled, threshold_value::text AS threshold_value, levels FROM approval_setting WHERE company_id = $1 AND section = $2`,
      [s.companyId, section],
    )).rows[0];
    return { status: 200, body: row };
  },
});

// Owner dashboard (Stage 7 step 4): production status per plant, read only. Management (ADMIN.MANAGE) only.
routes.push({
  method: "GET",
  pattern: /^\/api\/v1\/dashboard\/production$/,
  handler: async (ctx) => {
    const s = await requirePermission(ctx, "ADMIN.MANAGE");
    const db = ctx.db;
    const plants = (await db.query(
      `SELECT plant_id, code, name FROM plant WHERE company_id = $1 AND is_active ORDER BY code`,
      [s.companyId],
    )).rows;
    const jobs = (await db.query(
      `SELECT plant_id, status, count(*)::int AS jobs, sum(qty)::text AS planned_qty, sum(qty - pending_qty)::text AS produced_qty
         FROM job_card WHERE company_id = $1 AND status <> 'CANCELLED' GROUP BY plant_id, status`,
      [s.companyId],
    )).rows;
    const running = (await db.query(
      `SELECT j.plant_id, count(*)::int AS n
         FROM job_card_operation o JOIN job_card j ON j.job_card_id = o.job_card_id
        WHERE j.company_id = $1 AND o.status = 'RUNNING' GROUP BY j.plant_id`,
      [s.companyId],
    )).rows;
    const pendingNeg = (await db.query(
      `SELECT plant_id, count(*)::int AS n FROM stock_negative_exception WHERE company_id = $1 AND status = 'REQUESTED' GROUP BY plant_id`,
      [s.companyId],
    )).rows;
    const out = plants.map((p) => {
      const byStatus: Record<string, { jobs: number; planned_qty: string; produced_qty: string }> = {};
      for (const j of jobs.filter((x) => x.plant_id === p.plant_id)) {
        byStatus[j.status] = { jobs: j.jobs, planned_qty: j.planned_qty, produced_qty: j.produced_qty };
      }
      return {
        plant_id: p.plant_id,
        code: p.code,
        name: p.name,
        jobs_by_status: byStatus,
        operations_running: running.find((x) => x.plant_id === p.plant_id)?.n ?? 0,
        negative_stock_requests_pending: pendingNeg.find((x) => x.plant_id === p.plant_id)?.n ?? 0,
      };
    });
    return { status: 200, body: { generated_at: new Date().toISOString(), plants: out } };
  },
});

// Delete a supplier that has no transactions (032). Suppliers with receipts or returns are deactivated instead.
const supplierDeleteRoutes: { method: string; pattern: RegExp; handler: (ctx: Ctx, path: string) => Promise<Result> }[] = [
  {
    method: "DELETE",
    pattern: /^\/api\/v1\/suppliers\/[0-9a-fA-F-]{36}$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "SUPPLIER.DELETE");
      const id = requireUuid(path.split("/")[4], "supplier id");
      return inTransaction(ctx.db, s.userId, async (c) => {
        const row = (await c.query(`SELECT name FROM supplier WHERE supplier_id = $1 AND company_id = $2 FOR UPDATE`, [id, s.companyId])).rows[0];
        if (!row) throw new HttpError(404, "NOT_FOUND", "supplier not found in this company");
        const used = (await c.query(
          `SELECT (SELECT count(*) FROM goods_receipt WHERE supplier_id = $1) + (SELECT count(*) FROM purchase_return WHERE supplier_id = $1) AS n`,
          [id],
        )).rows[0].n as string;
        if (Number(used) > 0) {
          throw new HttpError(400, "BUSINESS_RULE", "this supplier has transactions, so it cannot be deleted; deactivate it instead");
        }
        await c.query(`DELETE FROM supplier_document_rule WHERE supplier_id = $1`, [id]);
        await c.query(`DELETE FROM supplier WHERE supplier_id = $1 AND company_id = $2`, [id, s.companyId]);
        return { status: 200, body: { supplier_id: id, deleted: true } };
      });
    },
  },
];
routes.push(...supplierDeleteRoutes);

// Purchase orders (Stage 2A): draft, submit, approve by a different person with the approval matrix right, send back, cancel.
const PO_QTY = /^\d{1,12}(\.\d{1,3})?$/;
const PO_RATE = /^\d{1,12}(\.\d{1,4})?$/;
const PO_ID = /^[0-9a-fA-F-]{36}$/;

interface PoLine { item_id: string; uom_id: string; qty: string; rate: string }

function parsePoLines(raw: unknown): PoLine[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new HttpError(400, "VALIDATION", "lines must be a non-empty list");
  return raw.map((r, i) => {
    const row = (typeof r === "object" && r !== null ? r : {}) as Record<string, unknown>;
    const qty = String(row.qty ?? "");
    const rate = String(row.rate ?? "");
    if (!PO_QTY.test(qty) || Number(qty) <= 0) throw new HttpError(400, "VALIDATION", `line ${i + 1}: qty must be a positive number with up to 3 decimals`);
    if (!PO_RATE.test(rate)) throw new HttpError(400, "VALIDATION", `line ${i + 1}: rate must be a number with up to 4 decimals`);
    return { item_id: requireUuid(row.item_id, `lines[${i}].item_id`), uom_id: requireUuid(row.uom_id, `lines[${i}].uom_id`), qty, rate };
  });
}

function poNextStep(status: string): string {
  switch (status) {
    case "DRAFT": return "Submit for approval";
    case "SUBMITTED": return "Waiting for approval by a different user";
    case "APPROVED": return "Approved. Ready to receive goods against it";
    case "CANCELLED": return "Cancelled";
    default: return "";
  }
}

/** Loads a purchase order in this company, locked for the change that follows. */
async function lockPo(c: PoolClient, companyId: string, id: string) {
  const po = (await c.query(
    `SELECT purchase_order_id, status, created_by, doc_number FROM purchase_order WHERE purchase_order_id = $1 AND company_id = $2 FOR UPDATE`,
    [id, companyId],
  )).rows[0];
  if (!po) throw new HttpError(404, "NOT_FOUND", "purchase order not found in this company");
  return po as { purchase_order_id: string; status: string; created_by: string | null; doc_number: string };
}

async function requireApprovalRight(c: PoolClient, userId: string, companyId: string): Promise<void> {
  const ok = (await c.query(`SELECT approval_granted($1, $2, 'PURCHASE_ORDER') AS ok`, [userId, companyId])).rows[0].ok as boolean;
  if (!ok) throw new HttpError(403, "APPROVAL_NOT_GRANTED", "this user has no purchase order approval right in the approval matrix");
}

async function poDetail(c: PoolClient, id: string) {
  const head = (await c.query(
    `SELECT po.purchase_order_id, po.doc_number, po.doc_date, po.status, po.total_value::text, po.supplier_id, po.plant_id,
            po.fy_id, po.last_note, po.approved_at, po.submitted_at, sp.code AS supplier_code, sp.name AS supplier_name
       FROM purchase_order po JOIN supplier sp ON sp.supplier_id = po.supplier_id WHERE po.purchase_order_id = $1`, [id],
  )).rows[0];
  const lines = (await c.query(
    `SELECT pol.line_no, pol.item_id, pol.uom_id, pol.qty::text, pol.rate::text, pol.line_value::text,
            COALESCE((SELECT SUM(gl.qty) FROM goods_receipt_line gl WHERE gl.purchase_order_line_id = pol.purchase_order_line_id), 0)::text AS received_qty
       FROM purchase_order_line pol WHERE pol.purchase_order_id = $1 ORDER BY pol.line_no`, [id],
  )).rows;
  const receipts = (await c.query(
    `SELECT goods_receipt_id, doc_number, doc_date, total_value::text FROM goods_receipt
      WHERE purchase_order_id = $1 ORDER BY doc_date, doc_number`, [id],
  )).rows;
  return { ...head, next_step: poNextStep(head.status), lines, receipts };
}

const purchaseOrderRoutes: { method: string; pattern: RegExp; handler: (ctx: Ctx, path: string) => Promise<Result> }[] = [
  {
    method: "GET",
    pattern: /^\/api\/v1\/purchase-orders$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "PURCHASE_ORDER.VIEW");
      const rows = (await ctx.db.query(
        `SELECT po.purchase_order_id, po.doc_number, po.doc_date, po.status, po.total_value::text, po.supplier_id, sp.code AS supplier_code
           FROM purchase_order po JOIN supplier sp ON sp.supplier_id = po.supplier_id
          WHERE po.company_id = $1 ORDER BY po.doc_date DESC, po.doc_number DESC LIMIT 200`, [s.companyId],
      )).rows;
      return { status: 200, body: rows.map((r) => ({ ...r, next_step: poNextStep(r.status) })) };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/purchase-orders\/[0-9a-fA-F-]{36}$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PURCHASE_ORDER.VIEW");
      const id = requireUuid(path.split("/")[4], "purchase order id");
      const owned = (await ctx.db.query(`SELECT 1 FROM purchase_order WHERE purchase_order_id = $1 AND company_id = $2`, [id, s.companyId])).rowCount;
      if (!owned) throw new HttpError(404, "NOT_FOUND", "purchase order not found in this company");
      const c = await ctx.db.connect();
      try {
        return { status: 200, body: await poDetail(c, id) };
      } finally {
        c.release();
      }
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/purchase-orders$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PURCHASE_ORDER.CREATE");
      const b = bodyObject(ctx.body);
      const supplier = requireUuid(b.supplier_id, "supplier_id");
      const plant = requireUuid(b.plant_id, "plant_id");
      if (typeof b.doc_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.doc_date)) {
        throw new HttpError(400, "VALIDATION", "doc_date must be a date (YYYY-MM-DD)");
      }
      const lines = parsePoLines(b.lines);
      return idempotentWrite(ctx, s, path, async (c) => {
        await requireSameCompany(c, "supplier", "supplier_id", supplier, s.companyId, "supplier");
        await requireSameCompany(c, "plant", "plant_id", plant, s.companyId, "plant");
        for (const l of lines) {
          await requireSameCompany(c, "item", "item_id", l.item_id, s.companyId, "item");
          await requireSameCompany(c, "uom", "uom_id", l.uom_id, s.companyId, "unit");
        }
        const fy = (await c.query(
          `SELECT fy_id FROM financial_year WHERE company_id = $1 AND $2::date BETWEEN start_date AND end_date`,
          [s.companyId, b.doc_date],
        )).rows[0];
        if (!fy) throw new HttpError(400, "VALIDATION", `no financial year covers ${b.doc_date}; add one in Masters`);
        let total = Dec.zero(MONEY_SCALE);
        const values = lines.map((l) => {
          const v = lineValue(Dec.parse(l.qty), Dec.parse(l.rate), Dec.parse("0"));
          total = total.add(v);
          return v;
        });
        const docNo = (await c.query(`SELECT next_doc_number($1, $2, $3, 'PO', NULL) AS n`, [s.companyId, plant, fy.fy_id])).rows[0].n as string;
        const id = (await c.query(
          `INSERT INTO purchase_order (company_id, plant_id, fy_id, doc_number, doc_date, supplier_id, status, total_value, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,'DRAFT',$7,$8) RETURNING purchase_order_id`,
          [s.companyId, plant, fy.fy_id, docNo, b.doc_date, supplier, total.toString(), s.userId],
        )).rows[0].purchase_order_id as string;
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i];
          await c.query(
            `INSERT INTO purchase_order_line (company_id, purchase_order_id, line_no, item_id, uom_id, qty, rate, line_value)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [s.companyId, id, i + 1, l.item_id, l.uom_id, l.qty, l.rate, values[i].toString()],
          );
        }
        return { status: 201, body: { purchase_order_id: id, doc_number: docNo, status: "DRAFT", total_value: total.toString() } };
      });
    },
  },
  {
    method: "PATCH",
    pattern: /^\/api\/v1\/purchase-orders\/[0-9a-fA-F-]{36}$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PURCHASE_ORDER.EDIT");
      const id = requireUuid(path.split("/")[4], "purchase order id");
      const b = bodyObject(ctx.body);
      const lines = parsePoLines(b.lines);
      return idempotentWrite(ctx, s, path, async (c) => {
        const po = await lockPo(c, s.companyId, id);
        if (po.status !== "DRAFT") throw new HttpError(400, "BUSINESS_RULE", `a purchase order that is ${po.status} cannot be changed; only a draft can`);
        for (const l of lines) {
          await requireSameCompany(c, "item", "item_id", l.item_id, s.companyId, "item");
          await requireSameCompany(c, "uom", "uom_id", l.uom_id, s.companyId, "unit");
        }
        let total = Dec.zero(MONEY_SCALE);
        const values = lines.map((l) => {
          const v = lineValue(Dec.parse(l.qty), Dec.parse(l.rate), Dec.parse("0"));
          total = total.add(v);
          return v;
        });
        await c.query(`DELETE FROM purchase_order_line WHERE purchase_order_id = $1`, [id]);
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i];
          await c.query(
            `INSERT INTO purchase_order_line (company_id, purchase_order_id, line_no, item_id, uom_id, qty, rate, line_value)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [s.companyId, id, i + 1, l.item_id, l.uom_id, l.qty, l.rate, values[i].toString()],
          );
        }
        await c.query(`UPDATE purchase_order SET total_value = $1, last_note = NULL WHERE purchase_order_id = $2`, [total.toString(), id]);
        return { status: 200, body: { purchase_order_id: id, total_value: total.toString() } };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/purchase-orders\/[0-9a-fA-F-]{36}\/submit$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PURCHASE_ORDER.CREATE");
      const id = requireUuid(path.split("/")[4], "purchase order id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const po = await lockPo(c, s.companyId, id);
        if (po.status !== "DRAFT") throw new HttpError(400, "BUSINESS_RULE", `only a draft can be submitted; this one is ${po.status}`);
        await c.query(`UPDATE purchase_order SET status = 'SUBMITTED', submitted_by = $1, submitted_at = now() WHERE purchase_order_id = $2`, [s.userId, id]);
        return { status: 200, body: await poDetail(c, id) };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/purchase-orders\/[0-9a-fA-F-]{36}\/approve$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PURCHASE_ORDER.APPROVE");
      const id = requireUuid(path.split("/")[4], "purchase order id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const po = await lockPo(c, s.companyId, id);
        if (po.status !== "SUBMITTED") throw new HttpError(400, "BUSINESS_RULE", `only a submitted order can be approved; this one is ${po.status}`);
        if (po.created_by === s.userId) throw new HttpError(400, "SAME_USER_APPROVAL", "the person who created a purchase order cannot approve it");
        await requireApprovalRight(c, s.userId, s.companyId);
        await c.query(`UPDATE purchase_order SET status = 'APPROVED', approved_by = $1, approved_at = now() WHERE purchase_order_id = $2`, [s.userId, id]);
        return { status: 200, body: await poDetail(c, id) };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/purchase-orders\/[0-9a-fA-F-]{36}\/send-back$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PURCHASE_ORDER.APPROVE");
      const id = requireUuid(path.split("/")[4], "purchase order id");
      const note = typeof bodyObject(ctx.body).note === "string" ? String(bodyObject(ctx.body).note).trim() : "";
      if (note === "") throw new HttpError(400, "VALIDATION", "give the reason for sending the order back");
      return idempotentWrite(ctx, s, path, async (c) => {
        const po = await lockPo(c, s.companyId, id);
        if (po.status !== "SUBMITTED") throw new HttpError(400, "BUSINESS_RULE", `only a submitted order can be sent back; this one is ${po.status}`);
        await requireApprovalRight(c, s.userId, s.companyId);
        await c.query(`UPDATE purchase_order SET status = 'DRAFT', last_note = $1, submitted_by = NULL, submitted_at = NULL WHERE purchase_order_id = $2`, [note, id]);
        return { status: 200, body: await poDetail(c, id) };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/purchase-orders\/[0-9a-fA-F-]{36}\/cancel$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "PURCHASE_ORDER.CREATE");
      const id = requireUuid(path.split("/")[4], "purchase order id");
      return idempotentWrite(ctx, s, path, async (c) => {
        const po = await lockPo(c, s.companyId, id);
        if (po.status !== "DRAFT" && po.status !== "SUBMITTED") {
          throw new HttpError(400, "BUSINESS_RULE", `an approved order cannot be cancelled here; this one is ${po.status}`);
        }
        await c.query(`UPDATE purchase_order SET status = 'CANCELLED' WHERE purchase_order_id = $1`, [id]);
        return { status: 200, body: await poDetail(c, id) };
      });
    },
  },
];
routes.push(...purchaseOrderRoutes);

// Rename a user: display name and sign-in name (029). Changes are audited by the app_user trigger.
const userEditRoutes: { method: string; pattern: RegExp; handler: (ctx: Ctx, path: string) => Promise<Result> }[] = [
  {
    method: "PATCH",
    pattern: /^\/api\/v1\/users\/[0-9a-fA-F-]{36}$/,
    handler: async (ctx, path) => {
      const s = await requirePermission(ctx, "USER.EDIT");
      const id = requireUuid(path.split("/")[4], "user id");
      const b = bodyObject(ctx.body);
      const patch: { display_name?: string; username?: string } = {};
      if (b.display_name !== undefined) {
        if (typeof b.display_name !== "string" || b.display_name.trim() === "" || b.display_name.length > 60) {
          throw new HttpError(400, "VALIDATION", "display name must be 1 to 60 characters");
        }
        patch.display_name = b.display_name.trim();
      }
      if (b.username !== undefined) {
        if (typeof b.username !== "string" || !/^[A-Za-z0-9._-]{3,30}$/.test(b.username)) {
          throw new HttpError(400, "VALIDATION", "sign-in name must be 3 to 30 letters, digits, dots, dashes or underscores");
        }
        patch.username = b.username;
      }
      if (patch.display_name === undefined && patch.username === undefined) {
        throw new HttpError(400, "VALIDATION", "nothing to change");
      }
      return idempotentWrite(ctx, s, path, async (c) => {
        const cur = (await c.query(`SELECT username FROM app_user WHERE user_id = $1 AND company_id = $2`, [id, s.companyId])).rows[0];
        if (!cur) throw new HttpError(404, "NOT_FOUND", "user not found");
        if (patch.username !== undefined && patch.username !== cur.username) {
          const taken = (await c.query(`SELECT 1 FROM app_user WHERE company_id = $1 AND username = $2`, [s.companyId, patch.username])).rowCount;
          if (taken) throw new HttpError(409, "DUPLICATE", `the sign-in name ${patch.username} is already used in this company`);
        }
        await c.query(
          `UPDATE app_user SET display_name = COALESCE($3, display_name), username = COALESCE($4, username)
            WHERE user_id = $1 AND company_id = $2`,
          [id, s.companyId, patch.display_name ?? null, patch.username ?? null],
        );
        const row = (await c.query(`SELECT user_id, username, display_name FROM app_user WHERE user_id = $1`, [id])).rows[0];
        return { status: 200, body: row };
      });
    },
  },
];
routes.push(...userEditRoutes);

/** A blanket line starts at zero: its quantity comes only from releases. */
function blanketLineQty(v: unknown, i: number): string {
  if (v === undefined || v === null || v === "") return "0";
  if (typeof v === "string" && /^0(\.0{1,3})?$/.test(v)) return "0";
  throw new HttpError(400, "VALIDATION", `line ${i + 1}: a blanket line has no quantity until it is released`);
}

function parseOrderLines(raw: unknown, orderType = "REGULAR"): { item_id: string; uom_id: string; qty: string; rate: string; discount_pct: string; tax_rate_pct: string }[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 50) {
    throw new HttpError(400, "VALIDATION", "an order needs between 1 and 50 lines");
  }
  return raw.map((x, i) => {
    if (typeof x !== "object" || x === null) throw new HttpError(400, "VALIDATION", `line ${i + 1} is not an object`);
    const l = x as Record<string, unknown>;
    const money = (v: unknown, name: string, max: string) => {
      if (typeof v !== "string" || !/^\d{1,12}(\.\d{1,4})?$/.test(v) || Dec.parse(v).cmp(Dec.parse(max)) > 0) {
        throw new HttpError(400, "VALIDATION", `line ${i + 1}: ${name} must be a number between 0 and ${max}`);
      }
      return v;
    };
    return {
      item_id: requireUuid(l.item_id, `line ${i + 1} item_id`),
      uom_id: requireUuid(l.uom_id, `line ${i + 1} uom_id`),
      // A blanket line has no quantity until it is released; its rate is confirmed now.
      qty: orderType === "BLANKET" ? blanketLineQty(l.qty, i) : requireQty(l.qty, `line ${i + 1} qty`),
      rate: money(l.rate ?? "0", "rate", "999999999999"),
      discount_pct: money(l.discount_pct ?? "0", "discount", "100"),
      tax_rate_pct: money(l.tax_rate_pct ?? "0", "tax rate", "100"),
    };
  });
}


// The built web app (apps/web/dist) is served from WEB_DIR when it is set, so one process serves both.
const WEB_DIR = process.env.WEB_DIR ? resolve(process.env.WEB_DIR) : null;
const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".txt": "text/plain",
};

async function serveWeb(pathname: string, res: ServerResponse): Promise<void> {
  const wanted = normalize(join(WEB_DIR as string, decodeURIComponent(pathname)));
  // Never read outside the web folder.
  const inside = wanted.startsWith((WEB_DIR as string) + sep);
  let file = inside ? wanted : join(WEB_DIR as string, "index.html");
  try {
    const st = await stat(file);
    if (st.isDirectory()) file = join(file, "index.html");
    const body = await readFile(file);
    res.writeHead(200, { "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    // Unknown paths get the app itself, so the screens work on refresh.
    const body = await readFile(join(WEB_DIR as string, "index.html"));
    res.writeHead(200, { "content-type": CONTENT_TYPES[".html"] });
    res.end(body);
  }
}

// Plant access (Stage 7, step 1). A user works only in the plants in user_role_plant.
// Management users (holders of ADMIN.MANAGE: owner and admin) are not restricted.
// Every write is checked: the plant or warehouse named in the body, and the document named in the path.
const PLANT_DOCS: Record<string, { table: string; pk: string }> = {
  "job-cards": { table: "job_card", pk: "job_card_id" },
  "production-orders": { table: "production_order", pk: "production_order_id" },
  "sales-orders": { table: "sales_order", pk: "sales_order_id" },
  "sales-invoices": { table: "sales_invoice", pk: "sales_invoice_id" },
  "sales-receipts": { table: "sales_receipt", pk: "sales_receipt_id" },
  "goods-receipts": { table: "goods_receipt", pk: "goods_receipt_id" },
  "purchase-orders": { table: "purchase_order", pk: "purchase_order_id" },
  "purchase-returns": { table: "purchase_return", pk: "purchase_return_id" },
  inspections: { table: "inspection", pk: "inspection_id" },
  "stock-adjustments": { table: "stock_adjustment", pk: "adjustment_id" },
  "stock-counts": { table: "stock_count", pk: "count_id" },
  "material-return-requests": { table: "material_return_request", pk: "return_request_id" },
};
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

type RouteDb = Pool | PoolClient;
async function readRoute(db: RouteDb, companyId: string, routeId: string) {
  const head = (await db.query(
    `SELECT rh.route_id, rh.item_id, rh.code, rh.name, rh.is_active, i.code AS item_code
       FROM route_header rh JOIN item i ON i.item_id = rh.item_id
      WHERE rh.route_id = $1 AND rh.company_id = $2`, [routeId, companyId])).rows[0];
  if (!head) return null;
  const steps = (await db.query(
    `SELECT rs.route_step_id, rs.step_no, rs.operation_id, o.code AS operation_code, o.name AS operation_name,
            rs.plant_id, p.code AS plant_code, rs.output_item_id, oi.code AS output_item_code
       FROM route_step rs
       JOIN operation o ON o.operation_id = rs.operation_id
       JOIN plant p ON p.plant_id = rs.plant_id
       LEFT JOIN item oi ON oi.item_id = rs.output_item_id
      WHERE rs.route_id = $1 ORDER BY rs.step_no`, [routeId])).rows;
  const out = [];
  for (const st of steps) {
    const inputs = (await db.query(
      `SELECT rsi.component_item_id, rsi.uom_id, rsi.qty_per_unit::text, i.code AS component_code, i.description AS component_description
         FROM route_step_input rsi JOIN item i ON i.item_id = rsi.component_item_id
        WHERE rsi.route_step_id = $1 ORDER BY i.code`, [st.route_step_id])).rows;
    out.push({ ...st, inputs });
  }
  return { route_id: head.route_id, item_id: head.item_id, item_code: head.item_code, code: head.code, name: head.name, is_active: head.is_active, steps: out };
}

async function plantsAllowed(db: Pool, s: Session): Promise<string[] | null> {
  const mgmt = (await db.query(`SELECT user_has_permission($1, 'ADMIN.MANAGE') AS ok`, [s.userId])).rows[0].ok as boolean;
  if (mgmt) return null;
  const r = await db.query(
    `SELECT DISTINCT urp.plant_id FROM user_role_plant urp JOIN plant p ON p.plant_id = urp.plant_id WHERE urp.user_id = $1 AND p.company_id = $2`,
    [s.userId, s.companyId],
  );
  return r.rows.map((x) => x.plant_id as string);
}

async function enforcePlantAccess(db: Pool, s: Session, path: string, method: string, body: unknown): Promise<void> {
  if (method !== "POST" && method !== "PUT" && method !== "PATCH") return;
  const allowed = await plantsAllowed(db, s);
  if (allowed === null) return;
  const named: string[] = [];
  if (body && typeof body === "object" && !Array.isArray(body)) {
    const b = body as Record<string, unknown>;
    if (typeof b.plant_id === "string" && UUID_RE.test(b.plant_id)) named.push(b.plant_id);
    // Stores are named at the top of the body and on each line of a document.
    const scopes: Record<string, unknown>[] = [b];
    for (const v of Object.values(b)) {
      if (Array.isArray(v)) for (const row of v) if (row && typeof row === "object") scopes.push(row as Record<string, unknown>);
    }
    for (const scope of scopes) {
      for (const [k, v] of Object.entries(scope)) {
        // The receiving store of a transfer is checked when it is received, not when it is created.
        if (!k.endsWith("warehouse_id") || k === "to_warehouse_id" || typeof v !== "string" || !UUID_RE.test(v)) continue;
        const r = await db.query(`SELECT plant_id FROM warehouse WHERE warehouse_id = $1 AND company_id = $2`, [v, s.companyId]);
        if (r.rows[0]) named.push(r.rows[0].plant_id as string);
      }
    }
  }
  const m = /^\/api\/v1\/([a-z-]+)\/([^/]+)/.exec(path);
  if (m && UUID_RE.test(m[2])) {
    const [, seg, id] = m;
    const doc = PLANT_DOCS[seg];
    if (doc) {
      const r = await db.query(`SELECT plant_id FROM ${doc.table} WHERE ${doc.pk} = $1 AND company_id = $2`, [id, s.companyId]);
      if (r.rows[0]) named.push(r.rows[0].plant_id as string);
    } else if (seg === "stock-transfers") {
      // Receiving is done by the receiving plant; every other step by the sending plant.
      const side = /\/receive$/.test(path) ? "t.to_warehouse_id" : "t.from_warehouse_id";
      const r = await db.query(
        `SELECT w.plant_id FROM stock_transfer t JOIN warehouse w ON w.warehouse_id = ${side} WHERE t.transfer_id = $1 AND t.company_id = $2`,
        [id, s.companyId],
      );
      if (r.rows[0]) named.push(r.rows[0].plant_id as string);
    }
  }
  // A plant that is not in this company is left for the handler to refuse with its own message.
  const own = named.length
    ? (await db.query(`SELECT plant_id FROM plant WHERE plant_id = ANY($1::uuid[]) AND company_id = $2`, [named, s.companyId])).rows.map((x) => x.plant_id as string)
    : [];
  if (named.some((p) => own.includes(p) && !allowed.includes(p))) {
    throw new HttpError(403, "PLANT_NOT_ALLOWED", "this user works in a different plant; only management can post here");
  }
}

// Approval matrix by section (Stage 9). Off unless set in approval_setting. Approvers are the users granted the section.
const MATRIX_DOC: Record<string, { table: string; pk: string }> = {
  STOCK_ADJUSTMENT: { table: "stock_adjustment", pk: "adjustment_id" },
  STOCK_TRANSFER: { table: "stock_transfer", pk: "transfer_id" },
  STOCK_COUNT: { table: "stock_count", pk: "count_id" },
  MATERIAL_REQUEST: { table: "material_request", pk: "request_id" },
  PRODUCTION_ORDER: { table: "production_order", pk: "production_order_id" },
};

/** Value of a document in rupees, using the given cost or the warehouse's average cost. */
async function sectionDocValue(c: PoolClient, companyId: string, section: string, id: string): Promise<number> {
  const avg = `CASE WHEN b.on_hand_qty > 0 THEN b.value_amount / b.on_hand_qty ELSE 0 END`;
  let sql: string;
  if (section === "STOCK_ADJUSTMENT") {
    sql = `SELECT COALESCE(SUM(ABS(l.qty) * COALESCE(l.unit_cost, ${avg}, 0)), 0) AS v
             FROM stock_adjustment_line l LEFT JOIN stock_balance b ON b.warehouse_id = l.warehouse_id AND b.item_id = l.item_id
            WHERE l.adjustment_id = $1 AND l.company_id = $2`;
  } else if (section === "PRODUCTION_ORDER") {
    // Value of a production order for the matrix is its planned quantity.
    sql = `SELECT COALESCE(planned_qty, 0)::numeric AS v FROM production_order WHERE production_order_id = $1 AND company_id = $2`;
  } else if (section === "MATERIAL_REQUEST") {
    sql = `SELECT COALESCE(SUM(q.qty * COALESCE(${avg}, 0)), 0) AS v
             FROM material_request q
             LEFT JOIN LATERAL (SELECT b.on_hand_qty, b.value_amount FROM stock_balance b
                                  JOIN warehouse w ON w.warehouse_id = b.warehouse_id AND w.kind = 'RAW'
                                 WHERE b.item_id = q.item_id AND w.plant_id = q.plant_id
                                 ORDER BY b.on_hand_qty DESC LIMIT 1) b ON true
            WHERE q.request_id = $1 AND q.company_id = $2`;
  } else if (section === "STOCK_TRANSFER") {
    sql = `SELECT COALESCE(SUM(l.qty * COALESCE(${avg}, 0)), 0) AS v
             FROM stock_transfer_line l JOIN stock_transfer t ON t.transfer_id = l.transfer_id
             LEFT JOIN stock_balance b ON b.warehouse_id = t.from_warehouse_id AND b.item_id = l.item_id
            WHERE l.transfer_id = $1 AND l.company_id = $2`;
  } else {
    sql = `SELECT COALESCE(SUM(ABS(l.counted_qty - l.system_qty) * COALESCE(l.unit_cost, ${avg}, 0)), 0) AS v
             FROM stock_count_line l JOIN stock_count h ON h.count_id = l.count_id
             LEFT JOIN stock_balance b ON b.warehouse_id = h.warehouse_id AND b.item_id = l.item_id
            WHERE l.count_id = $1 AND l.company_id = $2`;
  }
  return Number((await c.query(sql, [id, companyId])).rows[0].v);
}

/**
 * Records one approver's signature when the section's matrix applies. Returns null when the document
 * needs no matrix (off, or below the threshold) and the normal approval runs. Otherwise returns the level
 * just signed; final is true when that was the last level, and the document is then approved.
 */
async function approvalGate(c: PoolClient, s: Session, section: string, id: string): Promise<{ final: boolean; level: number; levels: number } | null> {
  const doc = MATRIX_DOC[section];
  const head = (await c.query(`SELECT created_by FROM ${doc.table} WHERE ${doc.pk} = $1 AND company_id = $2 FOR UPDATE`, [id, s.companyId])).rows[0];
  if (!head) return null; // the approval itself reports "not found"
  const set = (await c.query(
    `SELECT enabled, threshold_value::text AS threshold, levels FROM approval_setting WHERE company_id = $1 AND section = $2`,
    [s.companyId, section],
  )).rows[0];
  const effective = set ?? (MATRIX_ON_BY_DEFAULT.has(section) ? { enabled: true, threshold: "0", levels: 1 } : undefined);
  if (!effective || !effective.enabled) return null;
  const value = await sectionDocValue(c, s.companyId, section, id);
  if (value < Number(effective.threshold)) return null;
  if (head.created_by === s.userId) throw new HttpError(400, "SAME_USER_APPROVAL", "the person who made this document cannot approve it");
  const granted = (await c.query(`SELECT approval_granted($1, $2, $3) AS ok`, [s.userId, s.companyId, section])).rows[0].ok as boolean;
  if (!granted) throw new HttpError(403, "APPROVAL_NOT_GRANTED", `this user is not in the approval matrix for ${section.replace("_", " ").toLowerCase()}`);
  const signed = (await c.query(
    `SELECT count(*)::int AS n, bool_or(approver_id = $3) AS mine FROM approval_record WHERE section = $1 AND doc_id = $2`,
    [section, id, s.userId],
  )).rows[0];
  if (signed.mine) throw new HttpError(400, "ALREADY_APPROVED", "you have already signed this document; a different approver must sign the next level");
  const level = Number(signed.n) + 1;
  await c.query(
    `INSERT INTO approval_record (company_id, section, doc_id, level, approver_id) VALUES ($1, $2, $3, $4, $5)`,
    [s.companyId, section, id, level, s.userId],
  );
  return { final: level >= Number(effective.levels), level, levels: Number(effective.levels) };
}

/** Response for a document that still needs more signatures. */
async function awaitingBody(c: PoolClient, section: string, id: string, gate: { level: number; levels: number }): Promise<Json> {
  const doc = MATRIX_DOC[section];
  const row = (await c.query(`SELECT ${doc.pk}, doc_number, status FROM ${doc.table} WHERE ${doc.pk} = $1`, [id])).rows[0];
  return { ...row, approval: { state: "AWAITING_APPROVAL", signed_level: gate.level, levels: gate.levels } };
}

/** Plants a read may show: a document by id is refused, and a list keeps only rows the user's plants own. */
async function plantScopeForRead(db: Pool, s: Session, path: string, body: Json): Promise<Json> {
  // Plant names, stores, and company settings are shared masters; only transactions are scoped.
  if (path.startsWith("/api/v1/lookups/") || path === "/api/v1/warehouses" || path === "/api/v1/company" || path.startsWith("/api/v1/auth/")) return body;
  const allowed = await plantsAllowed(db, s);
  if (allowed === null) return body;
  const m = /^\/api\/v1\/([a-z-]+)\/([^/]+)/.exec(path);
  if (m && UUID_RE.test(m[2])) {
    const [, seg, id] = m;
    const doc = PLANT_DOCS[seg];
    if (doc) {
      const r = await db.query(`SELECT plant_id FROM ${doc.table} WHERE ${doc.pk} = $1 AND company_id = $2`, [id, s.companyId]);
      if (r.rows[0] && !allowed.includes(r.rows[0].plant_id as string)) {
        throw new HttpError(403, "PLANT_NOT_ALLOWED", "this document belongs to another plant");
      }
    } else if (seg === "stock-transfers") {
      const r = await db.query(
        `SELECT wf.plant_id AS from_plant, wt.plant_id AS to_plant FROM stock_transfer t
           JOIN warehouse wf ON wf.warehouse_id = t.from_warehouse_id JOIN warehouse wt ON wt.warehouse_id = t.to_warehouse_id
          WHERE t.transfer_id = $1 AND t.company_id = $2`,
        [id, s.companyId],
      );
      const row = r.rows[0];
      if (row && !allowed.includes(row.from_plant) && !allowed.includes(row.to_plant)) {
        throw new HttpError(403, "PLANT_NOT_ALLOWED", "this transfer belongs to another plant");
      }
    }
    return body;
  }
  if (!Array.isArray(body)) return body;
  // Work out each warehouse's plant once for the whole list.
  const wh = new Set<string>();
  for (const row of body) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    for (const k of ["warehouse_id", "from_warehouse_id", "to_warehouse_id"]) if (typeof r[k] === "string") wh.add(r[k] as string);
  }
  const plantOf = new Map<string, string>();
  if (wh.size) {
    const rows = (await db.query(`SELECT warehouse_id, plant_id FROM warehouse WHERE warehouse_id = ANY($1::uuid[]) AND company_id = $2`, [[...wh], s.companyId])).rows;
    for (const x of rows) plantOf.set(x.warehouse_id as string, x.plant_id as string);
  }
  return body.filter((row) => {
    if (!row || typeof row !== "object") return true;
    const r = row as Record<string, unknown>;
    if (typeof r.plant_id === "string") return allowed.includes(r.plant_id);
    const from = typeof r.from_warehouse_id === "string" ? plantOf.get(r.from_warehouse_id) : undefined;
    const to = typeof r.to_warehouse_id === "string" ? plantOf.get(r.to_warehouse_id) : undefined;
    if (from !== undefined || to !== undefined) return (from !== undefined && allowed.includes(from)) || (to !== undefined && allowed.includes(to));
    if (typeof r.warehouse_id === "string") {
      const p = plantOf.get(r.warehouse_id);
      return p === undefined || allowed.includes(p);
    }
    return true; // masters with no plant (items, customers, suppliers) are shared
  });
}

export function createApp(db: Pool): Server {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && !url.pathname.startsWith("/api/") && WEB_DIR) {
        await serveWeb(url.pathname, res);
        return;
      }
      const route = routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
      if (!route) {
        throw new HttpError(404, "NOT_FOUND", `no route for ${req.method} ${url.pathname}`);
      }
      const session = await authenticate(db, bearer(req));
      const body = req.method === "POST" || req.method === "PUT" || req.method === "PATCH" ? await readBody(req) : undefined;
      const idemHeader = req.headers["idempotency-key"];
      const idemKey = typeof idemHeader === "string" && idemHeader.trim() ? idemHeader.trim() : undefined;
      // Every write must carry an Idempotency-Key (login and logout are the only exceptions).
      const isWrite = req.method === "POST" || req.method === "PATCH";
      const exempt = AUTH_EXEMPT_FROM_KEY.has(url.pathname);
      if (isWrite && !exempt && !idemKey) {
        throw new HttpError(400, "IDEMPOTENCY_KEY_REQUIRED", "the Idempotency-Key header is required on every write");
      }
      if (session) await enforcePlantAccess(db, session, url.pathname, req.method ?? "GET", body);
      const { status, body: out0 } = await route.handler({ db, session, body, idemKey }, url.pathname);
      const out = req.method === "GET" && session ? await plantScopeForRead(db, session, url.pathname, out0 as Json) : out0;

      if (url.pathname === "/api/v1/auth/logout" && status === 204) {
        const t = bearer(req);
        if (t) await logout(db, t);
      }
      send(res, status, out);
    } catch (err) {
      if (err instanceof HttpError) {
        send(res, err.status, { code: err.code, message: err.message });
      } else if (err instanceof AuthError) {
        send(res, err.status, { code: "AUTH", message: err.message });
      } else {
        console.error(err);
        send(res, 500, { code: "INTERNAL", message: "unexpected error" });
      }
    }
  });
}
