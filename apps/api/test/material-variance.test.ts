// Point 19: material against the BOM. More than 5% above the standard is flagged; at or under 5% is not.
import { test } from "node:test";
import assert from "node:assert/strict";
import { materialVariance, MATERIAL_VARIANCE_LIMIT_PCT } from "../src/app.ts";

test("the limit is 5 percent", () => {
  assert.equal(MATERIAL_VARIANCE_LIMIT_PCT, 5);
});

test("4 percent over the standard is not flagged", () => {
  assert.deepEqual(materialVariance(100, 104), { variance_pct: 4, flagged: false });
});

test("exactly 5 percent over is not flagged; just over is", () => {
  assert.equal(materialVariance(100, 105).flagged, false);
  assert.equal(materialVariance(100, 105.01).flagged, true);
});

test("under the standard is never flagged", () => {
  assert.deepEqual(materialVariance(100, 90), { variance_pct: -10, flagged: false });
});

test("no standard but material used is flagged; nothing used and no standard is not", () => {
  assert.deepEqual(materialVariance(0, 3), { variance_pct: null, flagged: true });
  assert.deepEqual(materialVariance(0, 0), { variance_pct: null, flagged: false });
});
