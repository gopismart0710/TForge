// Thin client for the TForge API. Quantities and money arrive as text and are displayed as sent.

const TOKEN_KEY = "tforge.token";

/** Sign-in and password-reset calls: no business write, so no Idempotency-Key is sent. */
const AUTH_PATHS = new Set(["/auth/login", "/auth/logout", "/auth/forgot-password", "/auth/reset-password"]);

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const session = {
  get token(): string | null {
    return sessionStorage.getItem(TOKEN_KEY);
  },
  set(token: string): void {
    sessionStorage.setItem(TOKEN_KEY, token);
  },
  clear(): void {
    sessionStorage.removeItem(TOKEN_KEY);
  },
};

interface CallOptions {
  /** Writes pass a key so a retried submission cannot create the record twice. */
  idempotencyKey?: string;
}

export async function api<T>(method: string, path: string, body?: unknown, opts: CallOptions = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (session.token) headers.authorization = `Bearer ${session.token}`;
  // The API requires a key on every write. Screens pass their own key so a retried submission is safe;
  // any other write gets a fresh key here.
  const isWrite = method === "POST" || method === "PATCH";
  if (isWrite && !AUTH_PATHS.has(path)) {
    headers["idempotency-key"] = opts.idempotencyKey ?? newKey();
  }

  const res = await fetch(`/api/v1${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) {
    throw new ApiError(res.status, data?.code ?? "ERROR", data?.message ?? `request failed (${res.status})`);
  }
  return data as T;
}

/** Friendly text for each error code the API returns. */
export function explain(err: unknown): string {
  if (!(err instanceof ApiError)) return "Something went wrong. Please try again.";
  switch (err.code) {
    case "R2_STOCK_SHORT": return "Not enough rejected stock for this quantity.";
    case "ALREADY_POSTED": return "This inspection has already been posted.";
    case "BUSINESS_RULE": return "Accepted plus rejected must equal the inspected quantity.";
    case "REFERENCE": return err.message;
    case "FORBIDDEN": return "Your user does not have permission for this action.";
    case "AUTH": return "Your session has ended. Please sign in again.";
    case "INVALID_LOGIN": return "Company code, user name or password is wrong.";
    case "RESET_INVALID": return "This reset link is invalid or has expired. Please request a new one.";
    case "VALIDATION": return err.message;
    default: return err.message;
  }
}

export function money(v: string): string {
  return Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function newKey(): string {
  return crypto.randomUUID();
}

export interface Warehouse { warehouse_id: string; code: string; name: string; kind: string; plant_id: string }
export interface Item { item_id: string; code: string; description: string }
export interface Supplier { supplier_id: string; code: string; name: string }
export interface InspectionRow {
  inspection_id: string;
  plant_id: string;
  item_id: string;
  inspected_qty: string;
  accepted_qty: string;
  rejected_qty: string;
}
export interface PostRejectsResult { inspection_id: string; rejected_value: string }
export interface PurchaseReturn {
  purchase_return_id: string;
  supplier_id: string;
  warehouse_id: string;
  item_id: string;
  qty: string;
  unit_cost: string;
  value_amount: string;
  returned_at: string;
  goods_receipt_id?: string | null;
  receipt_number?: string | null;
}
