import assert from "node:assert/strict";
import test from "node:test";
import { offsetDate, selectMobileDay, siteToday, startOfWeek } from "../lib/mobile-calendar";
import { previewWeek } from "../mobile/preview-schedule";

function previewSchedule(date: string) {
  return selectMobileDay(previewWeek(startOfWeek(date)), date);
}

test("the mobile preview uses the Edmonton calendar day, including daylight time", () => {
  assert.equal(siteToday(new Date("2026-01-01T06:30:00Z")), "2025-12-31");
  assert.equal(siteToday(new Date("2026-07-01T06:30:00Z")), "2026-07-01");
});

test("a week crosses New Year without skipping or duplicating days", () => {
  const { week, day, upcoming } = previewSchedule("2026-01-01");
  assert.equal(week.length, 7);
  assert.equal(week[0].date, "2025-12-29");
  assert.equal(week[6].date, "2026-01-04");
  assert.equal(week[3], day);
  assert.equal(upcoming[0].startDate, "2026-01-02");
  assert.equal(upcoming.at(-1)?.endDate, "2026-01-15");
  assert.equal(upcoming.reduce((sum, entry) => sum + entry.dayCount, 0), 14);
});

test("the team and personal tabs agree on the same demo rotation and days off", () => {
  for (let i = 0; i < 12; i++) {
    const { day, team } = previewSchedule(offsetDate("2026-01-01", i));
    assert.equal(day.shiftKind, i < 3 ? "DAY" : i < 6 ? "NIGHT" : "OFF");
    const teammate = team.find(entry => entry.name === "Ava Patel");
    assert.ok(teammate);
    if (i < 6) {
      assert.ok(["Post 1", "Post 11", "Post 12"].includes(teammate.code));
      assert.equal(teammate.code, day.code);
    } else {
      assert.equal(day.code, "OFF");
      assert.ok(team.every(entry => entry.code === "OFF"));
    }
  }
});
