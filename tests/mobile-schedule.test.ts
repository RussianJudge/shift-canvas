import assert from "node:assert/strict";
import test from "node:test";
import { demoSchedulerSnapshot as demo } from "../lib/demo-data";
import { isWeekStart, selectMobileDay } from "../lib/mobile-calendar";
import { buildMobileSchedule, resolveMobileCrew } from "../lib/mobile-schedule";
import { createMobileSession, mobileTokenHash } from "../lib/mobile-session";
import { buildAwayOvertimeAssignments } from "../lib/overtime";
import { shiftForDate } from "../lib/scheduling";
import { buildTemporaryLoanAssignmentNote } from "../lib/temporary-loans";
import type { StoredAssignment } from "../lib/types";
import { dateRange } from "../mobile/board-view";
import { scheduleCard, teamLabel } from "../mobile/schedule-view";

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
  assert.equal(leader.teamWeek?.length, 7);
  const sunday = "2027-01-03";
  assert.equal(selectMobileDay(leader, sunday).teamShift, shiftForDate(home, sunday));
  assert.equal(selectMobileDay({ ...leader, teamWeek: undefined }, sunday).teamShift, undefined);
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
  const vacation = scheduleCard(selectMobileDay(data, start).day, home.name);
  assert.equal(vacation.shiftKind, "OFF");
  assert.equal(vacation.team, "Training");
  assert.equal(vacation.badge, demo.timeCodes.find(code => code.id === "time-v")?.label);
  assert.equal(data.personal?.[1].code, "");
  assert.equal(data.personal?.[1].shiftLabel, "No assignment");
  assert.equal(scheduleCard(selectMobileDay(data, "2026-12-29").day, home.name).shiftKind, null);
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
  const { day, teamShift } = selectMobileDay(data, "2026-01-07");
  const card = scheduleCard(day, home.name);
  assert.equal(teamShift, "OFF");
  assert.equal(card.team, teamLabel(away.name));
  assert.equal(card.shiftKind, "NIGHT");
});

test("upcoming cards group only consecutive work for the same team, even across New Year", () => {
  const data = buildMobileSchedule({
    ...demo, assignments: [{ ...assignment, date: "2026-12-30" }],
    projectedAssignments: ["2026-12-31", "2027-01-01"].map(date => ({ ...assignment, date, awayScheduleName: "4" })),
  }, viewer, start);
  const { upcoming } = selectMobileDay(data, start);
  assert.deepEqual(upcoming.map(entry => {
    const card = scheduleCard(entry, "Shift 2");
    return [dateRange(entry.startDate, entry.endDate), card.team, card.badge];
  }), [["Dec 30", "Shift 2", "1 night"], ["Dec 31 – Jan 1", "Shift 4", "2 nights"]]);
});

test("a loan identifies the target team without showing the home shift as worked", () => {
  const notes = buildTemporaryLoanAssignmentNote({
    loanId: "test", role: "source", sourceScheduleId: home.id, targetScheduleId: away.id,
    targetCompetencyId: demo.competencies[0].id,
  });
  const data = buildMobileSchedule({
    ...demo, projectedAssignments: [], assignments: [{ ...assignment, notes, competencyId: null }],
  }, viewer, start);
  const card = scheduleCard(selectMobileDay(data, start).day, home.name);
  assert.equal(card.team, teamLabel(away.name));
  assert.equal(card.shiftKind, null);
  assert.equal(card.badge, "On loan");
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
