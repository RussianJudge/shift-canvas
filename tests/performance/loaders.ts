import assert from "node:assert/strict";
import * as data from "../../lib/data";
import { isCompletedSetCoveringDates } from "../../lib/scheduling";
import { measureLoader } from "../../lib/server-performance";
import { fixtureRead, fixtureSession, makeFixtures, month, today } from "../performance-fixture";

const worker = fixtureSession();
const leader = fixtureSession("leader");
const admin = fixtureSession("admin");
let tables = makeFixtures();
let batches: string[][] = [];
let pending: { table: string; deliver: () => void }[] = [];
let failure: unknown;
const personalRows: string[] = [];

// Release concurrent requests together. A dependent await creates a new batch
// without relying on CPU speed, timers, or an actual database.
globalThis.fetch = async input => {
  try {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, "https://fixture.invalid");
    const { table, page, range } = fixtureRead(tables, url);
    if (table === "schedule_assignments" && url.searchParams.get("employee_id") === "eq.emp0") {
      for (const row of page) {
        assert.ok("assignment_date" in row);
        personalRows.push(String(row.assignment_date));
      }
    }
    return new Promise<Response>(resolve => {
      if (pending.length === 0) setImmediate(() => {
        const current = pending;
        pending = [];
        batches.push(current.map(request => request.table));
        for (const request of current) request.deliver();
      });
      pending.push({
        table, deliver: () => resolve(Response.json(page, { headers: { "content-range": range } })),
      });
    });
  } catch (error) {
    failure = error;
    throw error;
  }
};

async function budget<T>(name: string, calls: number, waves: number, read: () => Promise<T>) {
  batches = [];
  const result = await read();
  if (failure) throw failure;
  const actual = batches.flat().length;
  console.log(name, actual, "reads,", batches.length, "batches:", batches.map(w => w.length).join("+"));
  assert.ok(actual > 0 && actual <= calls && batches.length <= waves, name + " exceeded budget");
  return result;
}

async function main() {
  const personal = await budget("personal", 6, 1, () => data.getPersonalScheduleView(month, worker));
  assert.equal(personalRows.filter(date => date.startsWith(month)).length, 15);
  assert.deepEqual(personalRows.filter(date => !date.startsWith(month)), ["2026-11-30"]);
  assert.equal(personal.status, "ready");
  assert.equal(personal.days.filter(day => !day.isOutsideMonth && day.code).length, 15);
  assert.equal((await data.getPersonalScheduleView(month, { ...worker, employeeId: null })).status, "unlinked");
  assert.equal((await data.getPersonalScheduleView(month, { ...worker, scheduleId: null })).status, "unassigned");
  assert.equal((await data.getPersonalScheduleView(month, { ...worker, scheduleId: "team2" })).status, "unassigned");

  const schedule = (viewer = worker) => data.getSchedulePageSnapshot(month, viewer, viewer.scheduleId);
  const view = await budget("team", 13, 2, schedule);
  assert.equal(view.schedules.length, 4);
  assert.equal(view.competencies.length, 20);
  assert.deepEqual(view.schedules.map(team => team.employees.length), [40, 0, 0, 0]);
  assert.equal(view.subSchedules.length, 0);
  assert.equal(Object.keys(view.assignmentIndex).filter(key => key.includes(":" + month)).length, 600);
  assert.equal(Object.keys(view.assignmentIndex).filter(key => key.startsWith("team0:emp0:" + month)).length, 15);
  assert.ok(!("assignments" in view || "projectedAssignments" in view));

  // The query, not just the selected label, must fall back to the home crew.
  const fourth = { ...leader, scheduleId: "team3", employeeId: "emp120" };
  for (const requested of [undefined, null, "removed", "sub:removed", "team1"]) {
    const selected = await data.getSchedulePageSnapshot(month, fourth, requested);
    const expected = requested === "team1" ? "team1" : "team3";
    assert.equal(selected.selectedScheduleId, expected);
    assert.equal(Object.keys(selected.assignmentIndex).filter(key => key.includes(":" + month)).length, 600);
    assert.ok(Object.keys(selected.assignmentIndex).every(key => key.startsWith(expected + ":")));
  }
  const missingHome = await data.getSchedulePageSnapshot(month, { ...fourth, scheduleId: null }, null);
  assert.equal(missingHome.selectedScheduleId, "team3");
  const unassigned = await data.getSchedulePageSnapshot(month, { ...leader, scheduleId: null, employeeId: null }, null);
  assert.equal(unassigned.selectedScheduleId, "team0");
  const all = await data.getSchedulePageSnapshot(month, fourth, "all");
  assert.equal(all.selectedScheduleId, "all");
  for (const team of all.schedules) {
    assert.equal(Object.keys(all.assignmentIndex).filter(key => key.startsWith(team.id + ":") && key.includes(":" + month)).length, 600);
  }

  const sub = await budget("sub", 10, 1, () => data.getSubSchedulesSnapshot(month, leader));
  assert.equal(sub.subSchedules[0].id, "sub1");
  await verifyScheduleCells();
  tables = makeFixtures();
  const mutuals = await budget("mutuals", 9, 5, () => data.getMutualsSnapshot(month, worker));
  assert.deepEqual(mutuals.postings[0].applications[0].dates, ["2027-01-01"]);
  const overtime = await budget("overtime", 19, 5, async () => {
    await Promise.all([
      data.getOvertimeMonths(month, worker),
      data.getFutureOvertimeClaimsForEmployee(worker.employeeId, today, worker),
    ]);
    return data.getOvertimeBoardSnapshot(month, worker);
  });
  assert.equal(overtime.assignments.filter(row => row.date.startsWith(month)).length, 2400);
  const [people] = await budget("personnel", 9, 2, () =>
    Promise.all([data.getPersonnelSnapshot(month, leader), data.getEmployeeAccounts(leader)]),
  );
  assert.deepEqual(people.unassignedEmployees.map(e => e.id), ["unassigned"]);
  const profile = await budget("profile", 5, 1, () => data.getProfileSnapshot({
    ...worker, employeeId: "unassigned", scheduleId: null,
  }));
  assert.equal(profile.employee?.id, "unassigned");
  assert.equal(profile.schedule, null);
  await budget("admin-options", 2, 1, () => data.getAdminScopeOptions(admin));

  const metrics = () => Promise.all([
    data.getMetricsSnapshot(month, leader),
    data.getMetricsOvertimeHistory(today, leader),
    data.getMetricsAssignmentHistory(today, leader),
  ]);
  const [, , history] = await budget("metrics", 24, 11, metrics);
  assert.equal(history.length, 10500);
  for (const count of [1000, 1001]) {
    tables = makeFixtures(count);
    const rows = await budget("history " + count, 8, 2, () => data.getMetricsAssignmentHistory(today, leader));
    assert.equal(rows.length, count);
    assert.equal(new Set(rows.map(row => row.employeeId + row.date)).size, count);
  }

  const logs: string[] = [];
  const original = console.info;
  console.info = line => logs.push(line);
  try {
    await Promise.all([
      measureLoader("metrics.history", leader.role, () => data.getMetricsAssignmentHistory(today, leader)),
      measureLoader("schedule.team", worker.role, schedule),
    ]);
    await assert.rejects(measureLoader("profile", worker.role, async () => {
      throw new Error("fixture-sensitive-value");
    }), /fixture-sensitive-value/);
    process.env.SCHWIFTY_PERF = "0";
    await measureLoader("profile", worker.role, () => data.getProfileSnapshot(worker));
  } finally {
    console.info = original;
  }
  assert.equal(logs.length, 3);
  assert.doesNotMatch(logs.join(" "), /fixture-sensitive-value|fixture.invalid|emp0|team0|employee_id|assignment_date|@/);
  const records = logs.map(line => JSON.parse(line));
  const historyTiming = records.find(row => row.loader === "metrics.history");
  assert.equal(historyTiming.reads.schedule_assignments.rows, 1001);
  assert.equal(historyTiming.reads.schedule_assignments.pages, 2);
  assert.equal(historyTiming.calls, 8);
  assert.equal(records.find(row => row.loader === "schedule.team").calls, 13);
  assert.equal(records.find(row => row.loader === "profile").completed, false);
  console.log("baseline passed");
}

async function verifyScheduleCells() {
  const scope = { company_id: "company", site_id: "site", business_area_id: "area" };
  const cell = {
    ...scope, schedule_id: "team0", employee_id: "emp0", shift_kind: "NIGHT", assignment_date: "2026-12-19",
    competency_id: "comp0", time_code_id: null, notes: "Night work",
  };
  tables.sub_schedules[0].summary_time_code_id = "summary";
  tables.time_codes = [
    { ...scope, id: "summary", code: "BH", label: "Baghouse", work_status: "working" },
    { ...scope, id: "leave", code: "V", label: "Vacation", work_status: "off" },
  ];
  tables.sub_schedule_assignments = [
    { ...cell, id: "task", sub_schedule_id: "sub1", assignment_date: "2026-12-01", notes: "Cover" },
  ];
  tables.schedule_assignments.push(
    cell,
    { ...cell, assignment_date: "2026-12-20", schedule_id: "team1", notes: "OT|claimant:emp0|claim:comp0" },
    { ...cell, assignment_date: "2026-12-21", competency_id: null, time_code_id: "leave" },
    { ...cell, assignment_date: "2026-12-22", business_area_id: "legacy" },
    { ...cell, assignment_date: "2026-12-23", schedule_id: "outside" },
    { ...cell, employee_id: "emp42", notes: null },
    { ...cell, employee_id: "emp81", notes: "MUT|posting:post|target:team0|partner:emp0" },
    { ...cell, employee_id: "emp121", notes: "LOAN|id:test|role:target|source:team3|target:team0|comp:comp0" },
  );
  tables.overtime_claims = [{ ...cell, id: "claim", employee_id: "emp41" }];
  tables.schedule_employee_order = [
    { ...scope, schedule_id: "team0", employee_id: "emp7", sort_order: 1 },
    { ...scope, schedule_id: "team1", employee_id: "emp47", sort_order: 1 },
  ];
  const personal = await data.getPersonalScheduleView(month, worker);
  const day = (n: string) => personal.days.find(d => d.date === month + "-" + n)!;
  assert.equal(day("01").code, "BH");
  assert.equal(day("01").notes, "Cover");
  assert.equal(day("01").subScheduleName, "Fixture sub");
  assert.equal(day("02").shiftLabel, "Day shift");
  assert.equal(day("19").shiftLabel, "Night shift");
  assert.equal(day("20").awayScheduleName, "602");
  assert.equal(day("20").code, "1");
  assert.equal(day("21").shiftLabel, "Vacation");
  assert.equal(day("21").isWorking, false);
  assert.equal(day("22").code, "1", "scoped employee and shift override stale assignment metadata");
  assert.equal(day("23").code, "");
  const team = await data.getSchedulePageSnapshot(month, leader);
  assert.deepEqual(team.scheduleEmployeeOrderBySchedule, { team0: ["emp7"] });
  assert.deepEqual(team.schedules.map(s => s.employees.length), [40, 2, 1, 1]);
  assert.ok(!("email" in team.schedules[0].employees[0]));
  assert.equal(team.assignmentIndex["team0:emp0:2026-12-01"], undefined);
  assert.equal(team.assignmentIndex["team0:emp0:2026-12-22"].competencyId, "comp0");
  assert.equal(team.projectedAssignmentIndex["team0:emp0:2026-12-01"].timeCodeId, "summary");
  assert.equal(team.projectedAssignmentIndex["team0:emp0:2026-12-20"].awayScheduleName, "602");
  assert.equal(team.projectedAssignmentIndex["team0:emp0:2026-12-23"], undefined);
  assert.deepEqual(team.visitorKeys, ["emp42", "emp81", "emp121"].map(id => "team0:" + id + ":2026-12-19"));
  assert.equal(team.claimsByScheduleDateCompetency["team0:2026-12-19:comp0"][0].employeeId, "emp41");
  assert.equal(team.completedSetDateKeys.length, 6);
  assert.equal(await data.getTemporaryLoanSchedules(worker), null);
  const choices = await data.getTemporaryLoanSchedules(leader);
  assert.deepEqual(choices?.map(s => s.employees.length), [40, 40, 40, 40]);
  assert.deepEqual(choices?.[1].employees[0].competencyIds, ["comp0"]);

  // Shift 2's June 2-4 Post 13 falls inside a longer completed set.
  const dates = ["2026-06-02", "2026-06-03", "2026-06-04"];
  tables.schedules[1].start_date = "2026-05-30";
  tables.completed_sets.push({
    ...scope, schedule_id: "team1", month_key: "2026-05", start_date: "2026-05-30", end_date: dates[2],
  });
  for (const date of ["2026-05-29", "2026-05-30", ...dates]) {
    tables.schedule_assignments.push({
      ...cell, employee_id: "emp40", schedule_id: "team1", assignment_date: date, competency_id: "comp12",
    });
  }
  const june = await data.getSchedulePageSnapshot("2026-06", leader, "team1");
  assert.equal(june.assignmentIndex["team1:emp40:2026-05-29"], undefined);
  assert.equal(june.assignmentIndex["team1:emp40:2026-05-30"].competencyId, "comp12");
  assert.ok(isCompletedSetCoveringDates(june.completedSets, "team1", dates));
  for (const date of dates) {
    assert.ok(june.completedSetDateKeys.includes(date));
    assert.equal(june.assignmentIndex["team1:emp40:" + date].competencyId, "comp12");
  }
  const may = await data.getSchedulePageSnapshot("2026-05", leader, "team1");
  assert.equal(may.assignmentIndex["team1:emp40:2026-06-04"].competencyId, "comp12");
}

void main();
