// Authentication and permission checks for TForge.
// Passwords: scrypt with a random salt. Tokens: random 32 bytes; only their SHA-256 hash is stored.

import { randomBytes, scrypt as scryptCb, timingSafeEqual, createHash } from "node:crypto";
import { promisify } from "node:util";
import type { Pool, PoolClient } from "pg";

const scrypt = promisify(scryptCb) as (pw: string, salt: Buffer, keylen: number, opts: object) => Promise<Buffer>;

const SCRYPT = { N: 16384, r: 8, p: 1 };
const KEYLEN = 64;

export class AuthError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function hashPassword(password: string): Promise<string> {
  if (password.length < 8) throw new AuthError("password must be at least 8 characters", 400);
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEYLEN, SCRYPT);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, saltB64, keyB64] = parts;
  const expected = Buffer.from(keyB64, "base64");
  const actual = await scrypt(password, Buffer.from(saltB64, "base64"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export interface Session {
  userId: string;
  companyId: string;
  username: string;
}

/** Signs in with company code, username and password. Returns a bearer token. */
export async function login(
  db: Pool,
  companyCode: string,
  username: string,
  password: string,
  ttlHours = 12,
): Promise<{ token: string; session: Session }> {
  const row = (await db.query(
    `SELECT u.user_id, u.company_id, u.username, u.password_hash, u.is_active
       FROM app_user u JOIN company c ON c.company_id = u.company_id
      WHERE upper(c.code) = upper($1) AND u.username = $2`,
    [companyCode, username],
  )).rows[0];

  // Same error for unknown user, wrong password and inactive user: no account enumeration.
  const ok = row && row.is_active && (await verifyPassword(password, row.password_hash));
  if (!ok) throw new AuthError("invalid company, username or password", 401);

  const token = randomBytes(32).toString("base64url");
  await db.query(
    `INSERT INTO app_session (user_id, company_id, token_hash, expires_at)
     VALUES ($1, $2, $3, now() + make_interval(hours => $4))`,
    [row.user_id, row.company_id, tokenHash(token), ttlHours],
  );
  return { token, session: { userId: row.user_id, companyId: row.company_id, username: row.username } };
}

/** Returns the session for a valid, unexpired, unrevoked token of an active user. */
export async function authenticate(db: Pool, token: string | undefined): Promise<Session | null> {
  if (!token) return null;
  const row = (await db.query(
    `SELECT s.user_id, s.company_id, u.username
       FROM app_session s JOIN app_user u ON u.user_id = s.user_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.is_active`,
    [tokenHash(token)],
  )).rows[0];
  if (!row) return null;
  return { userId: row.user_id, companyId: row.company_id, username: row.username };
}

export async function logout(db: Pool, token: string): Promise<void> {
  await db.query(`UPDATE app_session SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL`, [
    tokenHash(token),
  ]);
}

/**
 * Checks a permission. A denial is written to the audit log (Stage 0 file 04: every denial is logged).
 * Pass the client of an open transaction if the check happens inside one.
 */
export async function can(db: Pool | PoolClient, session: Session, permission: string): Promise<boolean> {
  const allowed = (await db.query(`SELECT user_has_permission($1, $2) AS ok`, [session.userId, permission]))
    .rows[0].ok as boolean;
  if (!allowed) {
    await db.query(
      `INSERT INTO audit_log (company_id, user_id, action, entity_type, entity_id, reason)
       VALUES ($1, $2, 'DENY', 'permission', $2, $3)`,
      [session.companyId, session.userId, permission],
    );
  }
  return allowed;
}
