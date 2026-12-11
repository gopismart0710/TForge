// TForge REST API (v1). Built on node:http with no framework, so the surface stays small and auditable.
// Every write runs in one transaction that first records the acting user (for the audit trigger).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Pool, PoolClient } from "pg";
import { AuthError, authenticate, can, login, logout, type Session } from "../../../packages/auth/src/auth.ts";

type Json = Record<string, unknown> | unknown[] | null;

interface Ctx {
  db: Pool;
  session: Session | null;
  body: unknown;
  params: Record<string, string>;
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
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

interface Route {
  method: string;
  pattern: RegExp;
  handler: (ctx: Ctx) => Promise<{ status: number; body: Json }>;
}

const routes: Route[] = [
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
  {
    method: "GET",
    pattern: /^\/api\/v1\/customers$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "CUSTOMER.VIEW");
      const rows = (await ctx.db.query(
        `SELECT customer_id, code, name, is_active FROM customer WHERE company_id = $1 ORDER BY code`,
        [s.companyId],
      )).rows;
      return { status: 200, body: rows };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/customers$/,
    handler: async (ctx) => {
      const s = await requirePermission(ctx, "CUSTOMER.CREATE");
      const b = (ctx.body ?? {}) as Record<string, unknown>;
      if (typeof b.code !== "string" || !b.code.trim() || typeof b.name !== "string" || !b.name.trim()) {
        throw new HttpError(400, "VALIDATION", "code and name are required");
      }
      try {
        const row = await inTransaction(ctx.db, s.userId, async (c) => {
          const r = await c.query(
            `INSERT INTO customer (company_id, code, name) VALUES ($1, $2, $3) RETURNING customer_id, code, name`,
            [s.companyId, b.code, b.name],
          );
          return r.rows[0];
        });
        return { status: 201, body: row };
      } catch (err) {
        if ((err as { code?: string }).code === "23505") {
          throw new HttpError(409, "DUPLICATE", `customer code ${b.code} already exists`);
        }
        throw err;
      }
    },
  },
];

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
      const { status, body: out } = await route.handler({ db, session, body, params: {} });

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
