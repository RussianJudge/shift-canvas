import assert from "node:assert/strict";
import * as data from "../../lib/data";
import { measureLoader } from "../../lib/server-performance";
import { fixtureRead, fixtureSession, makeFixtures, month, today } from "../performance-fixture";

const worker = fixtureSession();
const leader = fixtureSession("leader");
const admin = fixtureSession("admin");
let tables = makeFixtures();
let batches: string[][] = [];
let pending: { table: string; deliver: () => void }[] = [];
let failure: unknown;

// Release concurrent requests together. A dependent await creates a new batch
// without relying on CPU speed, timers, or an actual database.
globalThis.fetch = async input => {
  try {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, "https://fixture.invalid");
    const { table, page, range } = fixtureRead(tables, url);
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
  const schedule = (viewer = worker) => Promise.all([
    data.getSchedulePageSnapshot(month, viewer, viewer.scheduleId),
    data.getScheduleEmployeeOrder(viewer),
  ]);
  const [view] = await budget("personal/team", 14, 2, schedule);
  assert.equal(view.schedules.length, 4);
  assert.equal(view.competencies.length, 20);
  assert.equal(view.assignments.filter(row => row.date.startsWith(month)).length, 600);
  assert.equal(view.assignments.filter(row => row.employeeId === worker.employeeId && row.date.startsWith(month)).length, 15);

  // The query, not just the selected label, must fall back to the home crew.
  const fourth = { ...leader, scheduleId: "team3", employeeId: "emp120" };
  for (const requested of [undefined, null, "removed", "sub:removed", "team1"]) {
    const selected = await data.getSchedulePageSnapshot(month, fourth, requested);
    const expected = requested === "team1" ? "team1" : "team3";
    assert.equal(selected.selectedScheduleId, expected);
    assert.equal(selected.assignments.filter(row => row.date.startsWith(month)).length, 600);
    assert.ok(selected.assignments.every(row => row.scheduleId === expected));
  }
  const missingHome = await data.getSchedulePageSnapshot(month, { ...fourth, scheduleId: null }, null);
  assert.equal(missingHome.selectedScheduleId, "team3");
  const unassigned = await data.getSchedulePageSnapshot(month, { ...leader, scheduleId: null, employeeId: null }, null);
  assert.equal(unassigned.selectedScheduleId, "team0");
  const all = await data.getSchedulePageSnapshot(month, fourth, "all");
  assert.equal(all.selectedScheduleId, "all");
  for (const team of all.schedules) {
    assert.equal(all.assignments.filter(row => row.date.startsWith(month) && row.scheduleId === team.id).length, 600);
  }

  const sub = await budget("sub", 24, 3, async () => {
    await schedule(leader);
    return data.getSubSchedulesSnapshot(month, leader);
  });
  assert.equal(sub.subSchedules[0].id, "sub1");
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
  assert.equal(records.find(row => row.loader === "schedule.team").calls, 14);
  assert.equal(records.find(row => row.loader === "profile").completed, false);
  console.log("baseline passed");
}

void main();
