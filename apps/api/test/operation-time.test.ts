// Point 16: active time per process leaves out paused time (pure rule, fixed timestamps).
import { test } from "node:test";
import assert from "node:assert/strict";
import { operationActiveMinutes } from "../src/app.ts";

const t = (hhmm: string) => new Date(`2026-12-19T${hhmm}:00+05:30`);

test("a process run with one pause counts the running time only", () => {
  const entries = [
    { type: "START", at: t("09:00") },
    { type: "PAUSE", at: t("09:20") },
    { type: "RESUME", at: t("09:50") },
    { type: "COMPLETE", at: t("10:10") },
  ];
  // 20 minutes before the pause and 20 after the resume: 40 minutes, not 70.
  assert.equal(operationActiveMinutes(entries, t("12:00")), 40);
});

test("a running process counts up to now", () => {
  const entries = [{ type: "START", at: t("09:00") }];
  assert.equal(operationActiveMinutes(entries, t("09:30")), 30);
});

test("a process paused at the moment of checking counts only up to the pause", () => {
  const entries = [{ type: "START", at: t("09:00") }, { type: "PAUSE", at: t("09:15") }];
  assert.equal(operationActiveMinutes(entries, t("11:00")), 15);
});

test("no entries means no time", () => {
  assert.equal(operationActiveMinutes([], t("11:00")), 0);
});
