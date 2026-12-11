// TForge REST API (v1). Built on node:http with no framework, so the surface stays small and auditable.
// Master data resources share one code path: same validation, permissions, audit trail and idempotency.
// Every write runs in one transaction that first records the acting user (for the audit trigger).

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Pool, PoolClient } from "pg";
import { AuthError, authenticate, can, login, logout, type Session } from "../../../packages/auth/src/auth.ts";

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
  | { name: string; kind: "ref"; table: string; pk: string; required?: boolean };

interface Resource {
  path: string;
  table: string;
  idColumn: string;
  permission: string; // prefix, e.g. CUSTOMER -> CUSTOMER.VIEW and CUSTOMER.CREATE
  fields: FieldSpec[];
}

const resources: Resource[] = [
  {
    path: "customers", table: "customer", idColumn: "customer_id", permission: "CUSTOMER",
    fields: [
      { name: "code", kind: "text", required: true },
      { name: "name", kind: "text", required: true },
      { name: "gstin", kind: "text" },
      { name: "pan", kind: "text" },
      { name: "state_code", kind: "text" },
      { name: "credit_days", kind: "int", min: 0 },
    ],
  },
  {
    path: "suppliers", table: "supplier", idColumn: "supplier_id", permission: "SUPPLIER",
    fields: [
      { name: "code", kind: "text", required: true },
      { name: "name", kind: "text", required: true },
      { name: "gstin", kind: "text" },
      { name: "pan", kind: "text" },
      { name: "state_code", kind: "text" },
      { name: "credit_days", kind: "int", min: 0 },
    ],
  },
  {
    path: "uoms", table: "uom", idColumn: "uom_id", permission: "UOM",
    fields: [
      { name: "code", kind: "text", required: true },
      { name: "decimals", kind: "int", min: 0, max: 6 },
      { name: "rounding_rule", kind: "enum", values: ["NONE", "UP", "NEAREST"] },
    ],
  },
  {
    path: "warehouses", table: "warehouse", idColumn: "warehouse_id", permission: "WAREHOUSE",
    fields: [
      { name: "code", kind: "text", required: true },
      { name: "name", kind: "text", required: true },
      { name: "kind", kind: "enum", required: true, values: ["RAW", "PRODUCTION", "WIP", "FINISHED", "REJECTED", "SCRAP", "VENDOR"] },
      { name: "plant_id", kind: "ref", table: "plant", pk: "plant_id", required: true },
    ],
  },
  {
    path: "items", table: "item", idColumn: "item_id", permission: "ITEM",
    fields: [
      { name: "code", kind: "text", required: true },
      { name: "description", kind: "text", required: true },
      { name: "category_id", kind: "ref", table: "item_category", pk: "category_id", required: true },
      { name: "base_uom_id", kind: "ref", table: "uom", pk: "uom_id", required: true },
      { name: "hsn_code", kind: "text" },
      { name: "inspection_required", kind: "bool" },
      { name: "batch_tracked", kind: "bool" },
      { name: "serial_tracked", kind: "bool" },
    ],
  },
];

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

/** Validates a request body against a resource. Returns only the known, cleaned fields. */
async function validate(
  db: Pool | PoolClient,
  res: Resource,
  companyId: string,
  body: unknown,
): Promise<Record<string, string | number | boolean>> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "VALIDATION", "request body must be a JSON object");
  }
  const input = body as Record<string, unknown>;
  const out: Record<string, string | number | boolean> = {};
  for (const f of res.fields) {
    const raw = input[f.name];
    const missing = raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "");
    if (missing) {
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
      case "enum":
        if (typeof raw !== "string" || !f.values.includes(raw)) {
          throw new HttpError(400, "VALIDATION", `${f.name} must be one of ${f.values.join(", ")}`);
        }
        out[f.name] = raw;
        break;
      case "ref": {
        if (typeof raw !== "string") throw new HttpError(400, "VALIDATION", `${f.name} must be an id`);
        // The referenced row must exist AND belong to the same company. Foreign keys alone do not check this.
        const found = await db.query(
          `SELECT 1 FROM ${f.table} WHERE ${f.pk} = $1 AND company_id = $2`,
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

function mapDbError(err: unknown): HttpError | null {
  const code = (err as { code?: string }).code;
  if (code === "23505") return new HttpError(409, "DUPLICATE", "a record with this code already exists");
  if (code === "23514") return new HttpError(400, "BUSINESS_RULE", "the value breaks a business rule");
  if (code === "23503") return new HttpError(400, "REFERENCE", "a referenced record does not exist");
  return null;
}

async function listRecords(ctx: Ctx, res: Resource): Promise<Result> {
  const s = await requirePermission(ctx, `${res.permission}.VIEW`);
  const cols = [res.idColumn, ...res.fields.map((f) => f.name)].join(", ");
  const rows = (await ctx.db.query(
    `SELECT ${cols} FROM ${res.table} WHERE company_id = $1 ORDER BY ${res.fields[0].name}`,
    [s.companyId],
  )).rows;
  return { status: 200, body: rows };
}

async function createRecord(ctx: Ctx, res: Resource, path: string): Promise<Result> {
  const s = await requirePermission(ctx, `${res.permission}.CREATE`);
  const hash = requestHash(path, ctx.body);

  try {
    return await inTransaction(ctx.db, s.userId, async (c) => {
      // Idempotency: claim the key inside this transaction. A concurrent or repeated request
      // waits here, then receives the stored answer instead of creating a second record.
      if (ctx.idemKey) {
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

      const values = await validate(c, res, s.companyId, ctx.body);
      const names = ["company_id", ...Object.keys(values)];
      const params = [s.companyId, ...Object.values(values)];
      const placeholders = names.map((_, i) => `$${i + 1}`).join(", ");
      const created = (await c.query(
        `INSERT INTO ${res.table} (${names.join(", ")}) VALUES (${placeholders})
         RETURNING ${[res.idColumn, ...Object.keys(values)].join(", ")}`,
        params,
      )).rows[0];

      const result: Result = { status: 201, body: created };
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

const routes: { method: string; pattern: RegExp; handler: (ctx: Ctx, path: string) => Promise<Result> }[] = [
  {
    method: "POST",
    pattern: /^\/api\/v1\/auth\/login$/,
    handler: async (ctx) => {
      const b = (ctx.body ?? {}) as Record<string, unknown>;
      if (typeof b.company !== "string" || typeof b.username !== "string" || typeof b.password !== "string") {
        throw new HttpError(400, "VALIDATION", "company, username and password are required");
      }
      const { token, session } = await login(ctx.db, b.company, b.username, b.password);
      return { status: 200, body: { token, user: { id: session.userId, username: session.username } } };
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
      return { status: 200, body: { id: s.userId, username: s.username, companyId: s.companyId } };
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
}

export function createApp(db: Pool): Server {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const route = routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
      if (!route) {
        throw new HttpError(404, "NOT_FOUND", `no route for ${req.method} ${url.pathname}`);
      }
      const session = await authenticate(db, bearer(req));
      const body = req.method === "POST" ? await readBody(req) : undefined;
      const idemHeader = req.headers["idempotency-key"];
      const idemKey = typeof idemHeader === "string" && idemHeader.trim() ? idemHeader.trim() : undefined;
      const { status, body: out } = await route.handler({ db, session, body, idemKey }, url.pathname);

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
