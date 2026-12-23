import assert from "node:assert/strict";
import { test } from "node:test";
import { scheduledChargeStopAt } from "../src/schedule";

test("schedule duration stops charging after the configured minutes", () => {
  const start = new Date(2026, 5, 10, 12, 0);
  assert.equal(scheduledChargeStopAt(start, 120, "")?.getTime(), start.getTime() + 120 * 60_000);
});

test("schedule uses the earlier of duration and fixed end time", () => {
  const start = new Date(2026, 5, 10, 12, 0);
  assert.equal(scheduledChargeStopAt(start, 120, "16:00")?.getTime(), new Date(2026, 5, 10, 14, 0).getTime());
  assert.equal(scheduledChargeStopAt(start, 300, "16:00")?.getTime(), new Date(2026, 5, 10, 16, 0).getTime());
});

test("schedule end time before start is interpreted as the next day", () => {
  const start = new Date(2026, 5, 10, 22, 30);
  assert.equal(scheduledChargeStopAt(start, 0, "02:00")?.getTime(), new Date(2026, 5, 11, 2, 0).getTime());
});

test("empty or invalid limits leave scheduled charging without a timed stop", () => {
  const start = new Date(2026, 5, 10, 12, 0);
  assert.equal(scheduledChargeStopAt(start, 0, ""), undefined);
  assert.equal(scheduledChargeStopAt(start, 0, "25:30"), undefined);
});
