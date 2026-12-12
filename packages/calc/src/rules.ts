// Business arithmetic. This is the only place money, quantity, tax, rounding and
// requirement calculations are defined (consistency rule C3).

import { Dec, type RoundMode } from "./decimal.ts";

export type RoundingPolicy = "PAISE" | "RUPEE"; // company.rounding_mode (Q16)
export type UomRounding = "NONE" | "UP" | "NEAREST"; // uom.rounding_rule (Q4)

export const MONEY_SCALE = 2;
export const QTY_SCALE = 3;
export const RATE_SCALE = 4;

/** Line value = qty x rate x (1 - discount%), rounded to paise. */
export function lineValue(qty: Dec, rate: Dec, discountPct: Dec): Dec {
  const gross = qty.mul(rate);
  const hundred = Dec.parse("100");
  const factor = hundred.sub(discountPct).div(hundred, 10, "HALF_UP");
  return gross.mul(factor).roundTo(MONEY_SCALE, "HALF_UP");
}

/** Tax on a taxable amount, rounded to paise. */
export function taxValue(taxable: Dec, ratePct: Dec): Dec {
  return taxable.mul(ratePct).div(Dec.parse("100"), MONEY_SCALE, "HALF_UP");
}

export interface InvoiceLine {
  qty: Dec;
  rate: Dec;
  discountPct: Dec;
  taxRatePct: Dec;
}

export interface InvoiceTotals {
  lines: { taxable: Dec; tax: Dec; total: Dec }[];
  taxable: Dec;
  tax: Dec;
  otherCharges: Dec;
  roundingOff: Dec;
  net: Dec;
}

/**
 * Invoice totals. Line totals are stored (gap G7), header = sum of lines + charges + rounding.
 * Rounding follows the company policy (Q16): PAISE leaves no round-off; RUPEE rounds the net to whole rupees.
 */
export function invoiceTotals(
  lines: InvoiceLine[],
  otherCharges: Dec,
  policy: RoundingPolicy,
): InvoiceTotals {
  const computed = lines.map((l) => {
    const taxable = lineValue(l.qty, l.rate, l.discountPct);
    const tax = taxValue(taxable, l.taxRatePct);
    return { taxable, tax, total: taxable.add(tax) };
  });
  const taxable = sum(computed.map((c) => c.taxable), MONEY_SCALE);
  const tax = sum(computed.map((c) => c.tax), MONEY_SCALE);
  const beforeRounding = taxable.add(tax).add(otherCharges.roundTo(MONEY_SCALE));
  const target = policy === "RUPEE" ? beforeRounding.roundTo(0, "HALF_UP") : beforeRounding.roundTo(MONEY_SCALE);
  const roundingOff = target.sub(beforeRounding).roundTo(MONEY_SCALE);
  return {
    lines: computed,
    taxable,
    tax,
    otherCharges: otherCharges.roundTo(MONEY_SCALE),
    roundingOff,
    net: target.roundTo(MONEY_SCALE),
  };
}

export function sum(values: Dec[], scale: number): Dec {
  return values.reduce((acc, v) => acc.add(v), Dec.zero(scale));
}

/**
 * Material requirement for a job (spec 6, Q4, Q5):
 *   required = qty_per_unit x production_qty x (1 + scrap% / 100), then rounded per UOM rule.
 * Process loss is applied the same way by passing it as part of the percentage.
 */
export function materialRequirement(
  qtyPerUnit: Dec,
  productionQty: Dec,
  scrapPct: Dec,
  uomRounding: UomRounding,
  uomDecimals: number,
): Dec {
  const hundred = Dec.parse("100");
  const factor = Dec.parse("1").add(scrapPct.div(hundred, 10, "HALF_UP"));
  const raw = qtyPerUnit.mul(productionQty).mul(factor);
  if (uomRounding === "UP") return raw.roundTo(uomDecimals, "UP");
  if (uomRounding === "NEAREST") return raw.roundTo(uomDecimals, "HALF_UP");
  return raw.roundTo(uomDecimals, "HALF_UP");
}

/** Converts a quantity with a UOM factor (1 from-unit = factor to-units). */
export function convertQty(qty: Dec, factor: Dec, toDecimals: number, mode: RoundMode = "HALF_UP"): Dec {
  return qty.mul(factor).roundTo(toDecimals, mode);
}

/**
 * Rule R7: accepted + rejected must equal inspected.
 * Returns null when valid, or the difference when not.
 */
export function inspectionDifference(inspected: Dec, accepted: Dec, rejected: Dec): Dec | null {
  const diff = inspected.sub(accepted.add(rejected));
  return diff.isNegative() || diff.units !== 0n ? diff : null;
}

/** Rule R6: invoice quantity cannot exceed dispatched and not yet invoiced. */
export function maxInvoiceable(dispatched: Dec, invoiced: Dec): Dec {
  const left = dispatched.sub(invoiced);
  return left.isNegative() ? Dec.zero(left.scale) : left;
}

export interface GstSplit {
  cgst: Dec;
  sgst: Dec;
  igst: Dec;
}

/**
 * GST on a line by place of supply (Q15: delivery address). Same state: CGST and SGST, each half the rate.
 * Different state: IGST at the full rate. CGST is rounded to paise and SGST takes the remainder,
 * so CGST + SGST always equals the tax on the line.
 */
export function gstSplit(taxable: Dec, ratePct: Dec, sameState: boolean): GstSplit {
  const tax = taxValue(taxable, ratePct);
  if (!sameState) return { cgst: Dec.zero(MONEY_SCALE), sgst: Dec.zero(MONEY_SCALE), igst: tax };
  const halfRate = ratePct.div(Dec.parse("2"), 4, "HALF_UP");
  const cgst = taxValue(taxable, halfRate);
  return { cgst, sgst: tax.sub(cgst), igst: Dec.zero(MONEY_SCALE) };
}
