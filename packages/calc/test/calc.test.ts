import { test } from "node:test";
import assert from "node:assert/strict";
import { Dec } from "../src/decimal.ts";
import {
  invoiceTotals,
  inspectionDifference,
  lineValue,
  materialRequirement,
  maxInvoiceable,
  taxValue,
} from "../src/rules.ts";

const d = (s: string) => Dec.parse(s);

test("Dec parses and prints with fixed scale", () => {
  assert.equal(d("1500").toString(), "1500");
  assert.equal(d("0.350").toString(), "0.350");
  assert.equal(d("-2.5").toString(), "-2.5");
  assert.equal(d("-0.05").toString(), "-0.05");
});

test("Dec rejects non-decimal input (no exponent, no comma)", () => {
  assert.throws(() => Dec.parse("1e3"));
  assert.throws(() => Dec.parse("1,000"));
  assert.throws(() => Dec.parse(""));
});

test("HALF_UP rounds away from zero on ties, for both signs", () => {
  assert.equal(d("2.345").roundTo(2, "HALF_UP").toString(), "2.35");
  assert.equal(d("-2.345").roundTo(2, "HALF_UP").toString(), "-2.35");
  assert.equal(d("2.344").roundTo(2, "HALF_UP").toString(), "2.34");
});

test("UP rounds any remainder away from zero (used for metre-based material)", () => {
  assert.equal(d("70.001").roundTo(0, "UP").toString(), "71");
  assert.equal(d("70.000").roundTo(0, "UP").toString(), "70");
});

test("Legacy invoice 1677: 1500 pcs x 0.350 with GST 28% = net 672.00", () => {
  const t = invoiceTotals(
    [{ qty: d("1500"), rate: d("0.3500"), discountPct: d("0"), taxRatePct: d("28") }],
    d("0"),
    "PAISE",
  );
  assert.equal(t.taxable.toString(), "525.00");
  assert.equal(t.tax.toString(), "147.00");
  assert.equal(t.net.toString(), "672.00");
  assert.equal(t.roundingOff.toString(), "0.00");
});

test("Legacy customer order: 150 x 10 with 18% tax = 1770", () => {
  const t = invoiceTotals(
    [{ qty: d("150"), rate: d("10.0000"), discountPct: d("0"), taxRatePct: d("18") }],
    d("0"),
    "PAISE",
  );
  assert.equal(t.taxable.toString(), "1500.00");
  assert.equal(t.tax.toString(), "270.00");
  assert.equal(t.net.toString(), "1770.00");
});

test("PAISE policy keeps paise and records no round-off", () => {
  // 100 x 0.6 = 60.00 plus 5% tax = 63.00. The legacy PO total of 70.76 also includes
  // excise, which TForge shows as a separate charge line (gap G8), not in this check.
  const t = invoiceTotals(
    [{ qty: d("100"), rate: d("0.6000"), discountPct: d("0"), taxRatePct: d("5") }],
    d("0"),
    "PAISE",
  );
  assert.equal(t.net.toString(), "63.00");
});

test("RUPEE policy rounds net to whole rupees and records the round-off", () => {
  // taxable 67.50 + tax 3.38 = 70.88 -> 71 with round-off +0.12
  const t = invoiceTotals(
    [{ qty: d("100"), rate: d("0.675"), discountPct: d("0"), taxRatePct: d("5") }],
    d("0"),
    "RUPEE",
  );
  assert.equal(t.taxable.toString(), "67.50");
  assert.equal(t.tax.toString(), "3.38");
  assert.equal(t.net.toString(), "71.00");
  assert.equal(t.roundingOff.toString(), "0.12");
  // Header identity: net = taxable + tax + other charges + rounding
  assert.equal(
    t.taxable.add(t.tax).add(t.otherCharges).add(t.roundingOff).toString(),
    t.net.toString(),
  );
});

test("line value applies discount and rounds to paise", () => {
  // 3 x 1.0000 with 10% discount = 2.70
  assert.equal(lineValue(d("3"), d("1.0000"), d("10")).toString(), "2.70");
  assert.equal(taxValue(d("67.50"), d("5")).toString(), "3.38");
});

test("Material need: legacy job card, 500 harnesses (QtyUsed matches)", () => {
  // Lamp holder 5 per unit -> 2,500; 2.8 male terminal 6 per unit -> 3,000
  assert.equal(materialRequirement(d("5"), d("500"), d("0"), "NONE", 3).toString(), "2500.000");
  assert.equal(materialRequirement(d("6"), d("500"), d("0"), "NONE", 3).toString(), "3000.000");
  // 0.14 m PVC per unit -> 70 m, 0.02 m heat shrink -> 10 m
  assert.equal(materialRequirement(d("0.14"), d("500"), d("0"), "NONE", 3).toString(), "70.000");
  assert.equal(materialRequirement(d("0.02"), d("500"), d("0"), "NONE", 3).toString(), "10.000");
});

test("Material need includes scrap, and rounding policy applies (Q4, Q5)", () => {
  // 1 per unit, 500 units, 2% scrap -> 510
  assert.equal(materialRequirement(d("1"), d("500"), d("2"), "NONE", 3).toString(), "510.000");
  // 0.14 per unit x 37 units = 5.18 m, rounded UP to whole metres -> 6
  assert.equal(materialRequirement(d("0.14"), d("37"), d("0"), "UP", 0).toString(), "6");
});

test("R7: accepted + rejected must equal inspected (legacy: 15,000 = 10,000 + 5,000)", () => {
  assert.equal(inspectionDifference(d("15000"), d("10000"), d("5000")), null);
  const diff = inspectionDifference(d("15000"), d("10000"), d("4000"));
  assert.ok(diff);
  assert.equal(diff.toString(), "1000");
});

test("R6: invoiceable quantity never negative", () => {
  assert.equal(maxInvoiceable(d("1000"), d("400")).toString(), "600");
  assert.equal(maxInvoiceable(d("400"), d("400")).toString(), "0");
  assert.equal(maxInvoiceable(d("400"), d("500")).toString(), "0");
});

test("two invoices from one order net to the same total as one invoice (legacy example)", () => {
  // Invoice 1: 1000 pcs, Invoice 2: 500 pcs, same rate and tax -> 448 + 224 = 672
  const first = invoiceTotals(
    [{ qty: d("1000"), rate: d("0.3500"), discountPct: d("0"), taxRatePct: d("28") }],
    d("0"),
    "PAISE",
  );
  const second = invoiceTotals(
    [{ qty: d("500"), rate: d("0.3500"), discountPct: d("0"), taxRatePct: d("28") }],
    d("0"),
    "PAISE",
  );
  assert.equal(first.net.toString(), "448.00");
  assert.equal(second.net.toString(), "224.00");
  assert.equal(first.net.add(second.net).toString(), "672.00");
});

test("GST by delivery state: same state splits CGST and SGST, other state takes IGST", async () => {
  const { gstSplit } = await import("../src/rules.ts");
  const d = (s: string) => Dec.parse(s);
  const same = gstSplit(d("1000.00"), d("18"), true);
  assert.equal(same.cgst.toString(), "90.00");
  assert.equal(same.sgst.toString(), "90.00");
  assert.equal(same.igst.toString(), "0.00");
  const inter = gstSplit(d("1000.00"), d("18"), false);
  assert.equal(inter.igst.toString(), "180.00");
  assert.equal(inter.cgst.toString(), "0.00");
});

test("GST split: CGST and SGST always add up to the line tax, even with odd paise", async () => {
  const { gstSplit, taxValue } = await import("../src/rules.ts");
  const d = (s: string) => Dec.parse(s);
  for (const [taxable, rate] of [["333.33", "5"], ["12.07", "12"], ["999.99", "28"]] as const) {
    const s = gstSplit(d(taxable), d(rate), true);
    assert.equal(s.cgst.add(s.sgst).toString(), taxValue(d(taxable), d(rate)).toString(), `${taxable} at ${rate}%`);
  }
});
