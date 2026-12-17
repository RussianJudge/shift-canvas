import assert from "node:assert/strict";
import test from "node:test";
import { demoSchedulerSnapshot as demo } from "../lib/demo-data";
import { isWeekStart, selectMobileDay } from "../lib/mobile-calendar";
import { buildMobileSchedule, resolveMobileCrew } from "../lib/mobile-schedule";
import { createMobileSession, mobileTokenHash } from "../lib/mobile-session";
import { buildAwayOvertimeAssignments } from "../lib/overtime";
import type { StoredAssignment } from "../lib/types";

const [home, away] = demo.schedules;
const member = home.employees[0];
const viewer = { role: "worker" as const, displayName: "Viewer", employeeId: member.id, scheduleId: away.id };
const start = "2026-12-28";
const assignment: StoredAssignment = {
  employeeId: member.id, scheduleId: home.id, competencyId: demo.competencies[0].id,
  date: start, shiftKind: "NIGHT", timeCodeId: null, notes: "Private text",
};

test("mobile sessions have unrelated secrets, a bounded lifetime and strict bearer parsing", () => {
  const { token, tokenHash, expiresAt } = createMobileSession(0);
  assert.notEqual(tokenHash, token);
  assert.notEqual(token, createMobileSession(0).token);
  assert.equal(Date.parse(expiresAt), 14 * 86400_000);
  const hash = (authorization: string) => mobileTokenHash(new Request("https://example.org", { headers: { authorization } }));
  assert.equal(hash("Bearer " + token), tokenHash);
  for (const invalid of ["", token, "Basic " + token, "Bearer " + tokenHash, "Bearer " + token + "."]) {
    assert.equal(hash(invalid), null);
  }
});

test("only real calendar Mondays can select a mobile window", () => {
  assert.ok(isWeekStart(start));
  for (const invalid of [null, "2026-02-30", "2026-12-29", "2026-99-99", "today"]) {
    assert.equal(isWeekStart(invalid), false);
  }
});

test("the roster wins over a stale profile and unassigned workers do not inherit another crew", () => {
  assert.equal(resolveMobileCrew(demo.schedules, viewer), home);
  assert.equal(resolveMobileCrew([away], viewer), undefined);
  const unassigned = { ...viewer, employeeId: null, scheduleId: null };
  const empty = buildMobileSchedule(demo, unassigned, start);
  assert.equal(empty.personal, null);
  assert.deepEqual(empty.roster, []);
  const leader = buildMobileSchedule(demo, { ...unassigned, role: "leader" }, start);
  assert.equal(leader.teamName, home.name);
  assert.equal(leader.personal, null);
});

test("live schedules expose only display fields with no synthetic work or leaked notes", () => {
  const other = away.employees[0];
  const data = buildMobileSchedule({
    ...demo, assignments: [assignment, { ...assignment, employeeId: other.id }],
    projectedAssignments: [{ ...assignment, timeCodeId: "time-v", competencyId: null, subScheduleName: "Training" }],
  }, viewer, start, { [home.id]: [home.employees[1].id] });
  assert.equal(data.personal?.length, 21);
  assert.equal(data.personal?.[0].code, "V");
  assert.equal(data.personal?.[0].detail, "Training");
  assert.equal(data.personal?.[0].isWorking, false);
  assert.equal(data.personal?.[1].code, "");
  assert.equal(data.personal?.[1].shiftLabel, "No assignment");
  assert.ok(data.roster[0].name.includes(home.employees[1].firstName));
  assert.equal(selectMobileDay(data, start).team.length, home.employees.length + 1);
  assert.equal(selectMobileDay(data, "2026-12-29").team.length, home.employees.length);
  assert.doesNotMatch(JSON.stringify(data), /Private text|employeeId|email|competencyIds|notes/);
});

test("mobile away overtime uses the worked shift on a home OFF day", () => {
  const projected = buildAwayOvertimeAssignments({
    schedule: home, awayAssignments: [{ ...assignment, scheduleId: away.id, date: "2026-01-07" }],
    homeAssignments: [], scheduleNames: { [away.id]: away.name }, timeCodes: demo.timeCodes, showWorkedShift: true,
  });
  const data = buildMobileSchedule({ ...demo, assignments: [], projectedAssignments: projected }, viewer, "2026-01-05");
  assert.equal(data.personal?.[2].shiftLabel, "Night shift");
  assert.equal(data.personal?.[2].detail, away.name);
});

test("the same post across days and nights is shown as two separate shifts", () => {
  const data = buildMobileSchedule({
    ...demo, projectedAssignments: [], assignments: [
      { ...assignment, date: "2026-12-29", shiftKind: "DAY" },
      { ...assignment, date: "2026-12-30", shiftKind: "NIGHT" },
    ],
  }, viewer, start);
  assert.deepEqual(selectMobileDay(data, start).upcoming.map(entry => entry.shiftKind), ["DAY", "NIGHT"]);
});
