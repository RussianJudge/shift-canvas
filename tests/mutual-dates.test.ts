import assert from "node:assert/strict";
import test from "node:test";

import { demoSchedulerSnapshot } from "../lib/demo-data";
import { formatMutualDate, getMutualDateWindow, getMutualShiftDates } from "../lib/mutuals";

const december = new Date("2026-12-17T12:00:00Z");

test("mutual card dates show the actual year on both sides of New Year", () => {
  assert.equal(formatMutualDate("2026-12-31"), "Dec 31, 2026");
  assert.equal(formatMutualDate("2027-01-01"), "Jan 1, 2027");
});

test("mutuals include next year and preserve current-year corrections", () => {
  const window = getMutualDateWindow(12, december);
  assert.deepEqual(window.years, ["2026", "2027"]);
  assert.equal(window.resolveMonth("2026-01"), "2026-01");
  assert.equal(window.resolveMonth("2027-05"), "2027-05");
  assert.equal(window.limit, "2027-12-17");
});

test("the configured horizon controls which years and months are selectable", () => {
  const short = getMutualDateWindow(2, december);
  assert.equal(short.resolveMonth("2027-12"), "2027-02");
  assert.equal(short.resolveMonth("2025-12"), "2026-12");
  assert.deepEqual(getMutualDateWindow(25, december).years, ["2026", "2027", "2028", "2029"]);
  assert.deepEqual(getMutualDateWindow(1, new Date("2026-05-01T00:00:00Z")).years, ["2026"]);
});

test("the last allowed day is included but off days and later shifts are hidden", () => {
  const schedule = {
    ...demoSchedulerSnapshot.schedules[0],
    startDate: "2027-01-01",
    dayShiftDays: 1,
    nightShiftDays: 1,
    offDays: 1,
  };
  const { limit } = getMutualDateWindow(1, new Date("2026-12-04T12:00:00Z"));
  assert.deepEqual(getMutualShiftDates(schedule, "2027-01", limit), [
    { date: "2027-01-01", shiftKind: "DAY" },
    { date: "2027-01-02", shiftKind: "NIGHT" },
    { date: "2027-01-04", shiftKind: "DAY" },
  ]);
  assert.deepEqual(getMutualShiftDates(schedule, "2027-02", limit), []);
});
