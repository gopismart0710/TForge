// Exact decimal arithmetic on BigInt. No floating point anywhere in TForge calculations (consistency rule C2).

export type RoundMode = "HALF_UP" | "UP" | "DOWN";

const DECIMAL_RE = /^-?\d+(\.\d+)?$/;

export class Dec {
  readonly units: bigint;
  readonly scale: number;

  private constructor(units: bigint, scale: number) {
    this.units = units;
    this.scale = scale;
  }

  static parse(text: string): Dec {
    const s = text.trim();
    if (!DECIMAL_RE.test(s)) {
      throw new Error(`not a decimal: "${text}"`);
    }
    const negative = s.startsWith("-");
    const body = negative ? s.slice(1) : s;
    const [whole, frac = ""] = body.split(".");
    const units = BigInt(whole + frac) * (negative ? -1n : 1n);
    return new Dec(units, frac.length);
  }

  static of(units: bigint, scale: number): Dec {
    if (!Number.isInteger(scale) || scale < 0) throw new Error(`bad scale ${scale}`);
    return new Dec(units, scale);
  }

  static zero(scale = 0): Dec {
    return new Dec(0n, scale);
  }

  private static pow10(n: number): bigint {
    return 10n ** BigInt(n);
  }

  private align(other: Dec): [bigint, bigint, number] {
    const s = Math.max(this.scale, other.scale);
    const a = this.units * Dec.pow10(s - this.scale);
    const b = other.units * Dec.pow10(s - other.scale);
    return [a, b, s];
  }

  add(other: Dec): Dec {
    const [a, b, s] = this.align(other);
    return new Dec(a + b, s);
  }

  sub(other: Dec): Dec {
    const [a, b, s] = this.align(other);
    return new Dec(a - b, s);
  }

  mul(other: Dec): Dec {
    return new Dec(this.units * other.units, this.scale + other.scale);
  }

  /** Divides and rounds to the requested scale. */
  div(other: Dec, scale: number, mode: RoundMode = "HALF_UP"): Dec {
    if (other.units === 0n) throw new Error("division by zero");
    // this / other = (u1 / 10^s1) / (u2 / 10^s2) = u1 * 10^(s2 + scale) / (u2 * 10^s1) at target scale
    const numerator = this.units * Dec.pow10(other.scale + scale);
    const denominator = other.units * Dec.pow10(this.scale);
    return new Dec(divRound(numerator, denominator, mode), scale);
  }

  /** Rounds to a smaller or equal scale using the given mode. */
  roundTo(scale: number, mode: RoundMode = "HALF_UP"): Dec {
    if (scale >= this.scale) {
      return new Dec(this.units * Dec.pow10(scale - this.scale), scale);
    }
    const drop = this.scale - scale;
    return new Dec(divRound(this.units, Dec.pow10(drop), mode), scale);
  }

  cmp(other: Dec): number {
    const [a, b] = this.align(other);
    return a < b ? -1 : a > b ? 1 : 0;
  }

  eq(other: Dec): boolean {
    return this.cmp(other) === 0;
  }

  isNegative(): boolean {
    return this.units < 0n;
  }

  toString(): string {
    if (this.scale === 0) return this.units.toString();
    const neg = this.units < 0n;
    const digits = (neg ? -this.units : this.units).toString().padStart(this.scale + 1, "0");
    const whole = digits.slice(0, digits.length - this.scale);
    const frac = digits.slice(digits.length - this.scale);
    return `${neg ? "-" : ""}${whole}.${frac}`;
  }
}

/** Integer division with a rounding mode. Works for negative numerators. */
export function divRound(numerator: bigint, denominator: bigint, mode: RoundMode): bigint {
  if (denominator === 0n) throw new Error("division by zero");
  const sign = numerator < 0n !== denominator < 0n ? -1n : 1n;
  const n = numerator < 0n ? -numerator : numerator;
  const d = denominator < 0n ? -denominator : denominator;
  let q = n / d;
  const r = n % d;
  if (r !== 0n) {
    if (mode === "UP") q += 1n;
    else if (mode === "HALF_UP" && r * 2n >= d) q += 1n;
  }
  return sign * q;
}
