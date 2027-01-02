import assert from "node:assert/strict";
import test from "node:test";

import {
  createTeamPreviewCache, TEAM_PREVIEW_LIFETIME_MS, teamPreviewAudience, teamReturnHref,
} from "../lib/team-schedule-preview";
import type { SchedulePageSnapshot } from "../lib/types";
import { fixtureSession } from "./performance-fixture";

const admin = fixtureSession("admin");
const audience = teamPreviewAudience(admin);
const month = "2026-12";
const snapshot: SchedulePageSnapshot = {
  month, selectedScheduleId: "team1",
  schedules: [{
    id: "team1", name: "602", employees: [], startDate: "2026-01-01",
    dayShiftDays: 3, nightShiftDays: 3, offDays: 6, competencyIds: [],
  }],
  assignmentIndex: {}, projectedAssignmentIndex: {}, claimsByScheduleDateCompetency: {},
  competencies: [], timeCodes: [], subSchedules: [], scheduleEmployeeOrderBySchedule: {},
  visitorKeys: [], completedSets: [], completedSetDateKeys: [],
};

test("only the verified viewer in the same workspace and viewing context can reuse a Team preview", () => {
  const cache = createTeamPreviewCache();
  cache.remember(audience, snapshot);
  for (const change of [
    { profileId: "other" }, { profileId: undefined }, { companyId: "other" }, { companyId: undefined },
    { role: "leader" as const }, { siteId: "other" }, { businessAreaId: "other" },
    { employeeId: null }, { scheduleId: "team2" }, { activeSiteId: null }, { activeBusinessAreaId: null },
  ]) {
    assert.equal(cache.read(teamPreviewAudience({ ...admin, ...change })), null);
  }
  assert.equal(cache.match(audience, month, "team1")?.snapshot, snapshot);
  cache.retainOnly(teamPreviewAudience(fixtureSession("worker")));
  assert.equal(cache.read(audience), null);
});

test("only a return to the same month carries the last selected shift", () => {
  const cache = createTeamPreviewCache();
  cache.remember(audience, snapshot);
  const expected = "/schedule?month=2026-12&schedule=team1";
  assert.equal(teamReturnHref("/schedule?month=2026-12", snapshot, month), expected);
  assert.equal(teamReturnHref("/schedule?month=2027-01", snapshot, null), expected);
  for (const href of ["/schedule", "/schedule?month=2027-01", "/schedule?month=2026-12&scope=mine",
    "/schedule?month=2026-12&schedule=team2", "/overtime?month=2026-12"]) {
    assert.equal(teamReturnHref(href, snapshot, new URLSearchParams(href.split("?")[1]).get("month")), null);
  }
  for (const shift of [null, "team0", "all", "sub:sub1"]) {
    assert.equal(cache.match(audience, month, shift), null);
  }
  assert.equal(cache.match(audience, "2027-01", "team1"), null);
  cache.remember(audience, { ...snapshot, month: "2027-01" });
  assert.equal(cache.match(audience, month, "team1"), null);
  cache.remember(audience, { ...snapshot, selectedScheduleId: null });
  assert.equal(cache.read(audience), null);
});

test("previews expire, are tab-local, and notify mounted readers on invalidation", (t) => {
  const now = t.mock.method(Date, "now", () => 1);
  const cache = createTeamPreviewCache();
  let notifications = 0;
  const unsubscribe = cache.subscribe(() => notifications++);
  cache.remember(audience, snapshot);
  assert.equal(createTeamPreviewCache().read(audience), null);
  now.mock.mockImplementation(() => 1 + TEAM_PREVIEW_LIFETIME_MS);
  assert.equal(cache.read(audience), null);
  cache.remember(audience, snapshot);
  cache.clear();
  assert.equal(cache.read(audience), null);
  assert.equal(notifications, 3);
  unsubscribe();
  cache.remember(audience, snapshot);
  assert.equal(notifications, 3);
});
