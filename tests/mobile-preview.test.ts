import assert from "node:assert/strict";
import test from "node:test";
import { offsetDate, selectMobileDay, siteToday, startOfWeek } from "../lib/mobile-calendar";
import { previewWeek } from "../mobile/preview-schedule";

function previewSchedule(date: string) {
  return selectMobileDay(previewWeek(startOfWeek(date)), date);
}

test("the demo switches team rosters across weeks without changing the personal schedule", () => {
  const start = "2026-01-05";
  const home = previewWeek(start);
  const other = home.teams?.find(team => team.id !== home.teamId);
  assert.ok(other);
  for (const monday of [start, offsetDate(start, 7)]) {
    const away = previewWeek(monday, other.id);
    assert.equal(away.teamId, other.id);
    assert.equal(away.homeTeamId, home.teamId);
    assert.equal(away.hasPersonal, true);
    assert.equal(away.personal, null);
    assert.ok(away.roster.every(row => row.week.length === 7 && row.week.every(day => day.code)));
    assert.notDeepEqual(away.roster.map(row => row.name), home.roster.map(row => row.name));
  }
  assert.deepEqual(previewWeek(start), home);
});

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
