import assert from "node:assert/strict";
import test from "node:test";
import { buildOvertimeAssignmentCounts, buildOvertimeClaimIndex } from "../lib/overtime-indexes";
import { getMonthDays, getExtendedMonthDays } from "../lib/scheduling";

import {
  buildCompletedSetCoverage,
  getWorkedSets,
  buildShortfallKey,
  findOvertimeShortfalls,
  getOpenSlotDates,
  groupShortfallNotices,
  buildShortfallNoticeKey,
} from "../lib/overtime-shortfalls";
import type { CompletedSet, SchedulerSnapshot, StoredAssignment } from "../lib/types";

// 2 day / 2 night / 4 off from 1 September: the first set is 1–4 September,
// days on the 1st and 2nd, nights on the 3rd and 4th.
const SCHEDULE = {
  id: "schedule-1",
  name: "1",
  startDate: "2026-09-01",
  dayShiftDays: 2,
  nightShiftDays: 2,
  offDays: 4,
  isActive: true,
  competencyIds: ["comp-ops"],
  employees: [],
};

const COMPETENCY = {
  id: "comp-ops",
  code: "OPS",
  label: "Operator",
  colorToken: "blue",
  requiredStaff: 2,
};

const FIRST_SET: CompletedSet = {
  scheduleId: "schedule-1",
  month: "2026-09",
  startDate: "2026-09-01",
  endDate: "2026-09-04",
};

function staffed(date: string, count: number): StoredAssignment[] {
  return Array.from({ length: count }, (_, index) => ({
    employeeId: `emp-${date}-${index}`,
    scheduleId: "schedule-1",
    date,
    competencyId: "comp-ops",
    timeCodeId: null,
    notes: null,
    shiftKind: "DAY" as const,
  }));
}

function snapshot(overrides: Partial<SchedulerSnapshot> = {}): SchedulerSnapshot {
  return {
    month: "2026-09",
    productionUnits: [],
    competencies: [COMPETENCY],
    timeCodes: [],
    schedules: [SCHEDULE],
    unassignedEmployees: [],
    // Day 1 is one short, day 2 two short, both nights fully staffed.
    assignments: [...staffed("2026-09-01", 1), ...staffed("2026-09-03", 2), ...staffed("2026-09-04", 2)],
    projectedAssignments: [],
    overtimeClaims: [],
    manualOvertimePostings: [],
    completedSets: [FIRST_SET],
    subSchedules: [],
    subScheduleAssignments: [],
    subScheduleMembers: [],
    ...overrides,
  } as SchedulerSnapshot;
}

function firstSetCoverage(source: SchedulerSnapshot) {
  return buildCompletedSetCoverage(source).filter((entry) => entry.dates[0] <= "2026-09-04");
}

test("four crews: one staffing pass and 1,200 counts give exactly the original coverage", () => {
  const competencies = Array.from({ length: 20 }, (_, i) => ({ ...COMPETENCY, id: "post" + i }));
  const schedules = ["01", "04", "07", "10"].map((day, i) => ({
    ...SCHEDULE, id: "team" + i, startDate: "2026-09-" + day, dayShiftDays: 3, nightShiftDays: 3,
    offDays: 6, competencyIds: competencies.map(c => c.id),
  }));
  const source = snapshot({ competencies, schedules });
  source.completedSets = schedules.flatMap(team =>
    getWorkedSets(team, getMonthDays(source.month), getExtendedMonthDays(source.month)).map(set => ({
      scheduleId: team.id, month: set.dates[0].slice(0, 7), startDate: set.dates[0], endDate: set.dates.at(-1)!,
    })),
  );
  source.assignments = source.completedSets.flatMap(set =>
    getExtendedMonthDays(source.month).filter(day => day.date >= set.startDate && day.date <= set.endDate)
      .flatMap(day => staffed(day.date, 40).map((row, i) => ({
        ...row, scheduleId: set.scheduleId, competencyId: competencies[i % 17].id,
      }))),
  );
  assert.equal(source.assignments.length, 2640);
  // Reference implementation: a full scan per post per date.
  const expected = buildCompletedSetCoverage(source, (target, date) =>
    source.assignments.reduce((sum, row) => sum + Number(
      row.scheduleId === target.scheduleId && row.date === date && row.competencyId === target.competencyId,
    ), 0),
  );
  let reads = 0;
  let lookups = 0;
  const rows = new Proxy(source.assignments, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && /^\d+$/.test(prop)) reads++;
      return Reflect.get(target, prop, receiver);
    },
  });
  const count = buildOvertimeAssignmentCounts(rows);
  const actual = buildCompletedSetCoverage({ ...source, assignments: rows }, (target, date) => {
    lookups++;
    return count(target, date);
  });
  assert.deepEqual(actual, expected);
  assert.equal(reads, 2640);
  assert.equal(lookups, 1200);
});

test("manual staffing separates schedules, sub-schedules, time codes and competencies", () => {
  const [row] = staffed("2026-09-01", 1);
  const code = { ...row, competencyId: null, timeCodeId: row.competencyId };
  const count = buildOvertimeAssignmentCounts([row, code, code], [{ ...row, id: "sub", subScheduleId: row.scheduleId }]);
  assert.equal(count(row, row.date), 1);
  assert.equal(count(code, code.date), 2);
  assert.equal(count({ ...row, scheduleId: null, subScheduleId: row.scheduleId }, row.date), 1);
  assert.equal(count({ ...code, scheduleId: null, subScheduleId: row.scheduleId }, row.date), 0);
});

test("index groups manual slots by claimant and generated shifts in segment order", () => {
  const [one] = staffed("2026-09-01", 1);
  const claim = { ...one, id: "a", employeeId: "one", manualPostingId: "posting" };
  const index = buildOvertimeClaimIndex([
    { ...claim, date: "2026-09-03" }, claim, { ...claim, employeeId: "two" },
    { ...claim, manualPostingId: null, employeeId: "other", scheduleId: "team2" },
  ]);
  assert.deepEqual([...index.byManualPosting.get("posting")!], ["one", "two"]);
  assert.deepEqual([...index.datesByEmployee(one.scheduleId, one.competencyId!, ["2026-09-01", "2026-09-03"])], [
    ["one", ["2026-09-01", "2026-09-03"]], ["two", ["2026-09-01"]],
  ]);
});

test("a completed set reports each segment's shortfall per date", () => {
  const [day, night] = firstSetCoverage(snapshot());

  assert.equal(day.shiftKind, "DAY");
  assert.deepEqual(day.dates, ["2026-09-01", "2026-09-02"]);
  assert.deepEqual(day.missingSlotsByDate, [1, 2]);
  assert.equal(day.maxMissing, 2);
  assert.equal(day.staffedPeople, 0.5);

  assert.equal(night.shiftKind, "NIGHT");
  assert.equal(night.maxMissing, 0);
});

test("an incomplete set is still work in progress, not overtime", () => {
  assert.deepEqual(buildCompletedSetCoverage(snapshot({ completedSets: [] })), []);
});

test("slots stack: the deeper slot covers only the dates short that many people", () => {
  const [day] = firstSetCoverage(snapshot());

  assert.deepEqual(getOpenSlotDates(day, 0), ["2026-09-01", "2026-09-02"]);
  assert.deepEqual(getOpenSlotDates(day, 1), ["2026-09-02"]);
});

test("shortfalls list every open slot once", () => {
  const shortfalls = findOvertimeShortfalls(snapshot(), "2026-09-01");

  assert.deepEqual(
    shortfalls.map((shortfall) => [shortfall.slotIndex, shortfall.dates]),
    [
      [0, ["2026-09-01", "2026-09-02"]],
      [1, ["2026-09-02"]],
    ],
  );
  assert.equal(shortfalls[0].competencyCode, "OPS");
  assert.equal(shortfalls[0].scheduleName, "1");
});

test("past dates are dropped, and a slot entirely in the past disappears", () => {
  const shortfalls = findOvertimeShortfalls(snapshot(), "2026-09-02");

  assert.deepEqual(
    shortfalls.map((shortfall) => [shortfall.slotIndex, shortfall.dates]),
    [
      [0, ["2026-09-02"]],
      [1, ["2026-09-02"]],
    ],
  );
  assert.deepEqual(findOvertimeShortfalls(snapshot(), "2026-09-03"), []);
});

test("a slot keeps its key while the dates it covers change", () => {
  // Someone is added on the 1st, so slot 0 now covers only the 2nd. It is still
  // the same open slot and must not read as a new one to announce.
  const before = findOvertimeShortfalls(snapshot(), "2026-09-01")[0];
  const after = findOvertimeShortfalls(
    snapshot({ assignments: [...staffed("2026-09-01", 2), ...staffed("2026-09-03", 2), ...staffed("2026-09-04", 2)] }),
    "2026-09-01",
  )[0];

  assert.deepEqual(after.dates, ["2026-09-02"]);
  assert.equal(after.key, before.key);
});

test("a newly deeper gap is a new slot with its own key", () => {
  const keys = findOvertimeShortfalls(snapshot(), "2026-09-01").map((shortfall) => shortfall.key);

  assert.equal(new Set(keys).size, 2);
});

test("the key leads with the month so one month's notices can be fetched together", () => {
  const key = buildShortfallKey({
    scheduleId: "schedule-1",
    competencyId: "comp-ops",
    segmentStart: "2026-09-01",
    slotIndex: 0,
  });

  assert.equal(key, "2026-09:schedule-1:comp-ops:2026-09-01:0");
});

test("a fully staffed completed set has no shortfalls", () => {
  const full = snapshot({
    assignments: ["2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04"].flatMap((date) => staffed(date, 2)),
  });

  assert.deepEqual(findOvertimeShortfalls(full, "2026-09-01"), []);
});

test("competencies the schedule does not require are ignored", () => {
  const other = { ...COMPETENCY, id: "comp-other", code: "OTH" };
  const shortfalls = findOvertimeShortfalls(snapshot({ competencies: [COMPETENCY, other] }), "2026-09-01");

  assert.ok(shortfalls.every((shortfall) => shortfall.competencyId === "comp-ops"));
});

test("one person short several posts in a set gets one notice, not one each", () => {
  const shortfalls = findOvertimeShortfalls(snapshot(), "2026-09-01");
  const notices = groupShortfallNotices(
    shortfalls.map((shortfall) => ({ employeeId: "emp-1", shortfall })),
  );

  assert.equal(notices.length, 1);
  assert.equal(notices[0].slotCount, 2);
  assert.deepEqual(notices[0].dates, ["2026-09-01", "2026-09-02"]);
  assert.equal(notices[0].scheduleName, "1");
});

test("each person gets their own notice", () => {
  const shortfalls = findOvertimeShortfalls(snapshot(), "2026-09-01");
  const notices = groupShortfallNotices(
    ["emp-1", "emp-2"].flatMap((employeeId) => shortfalls.map((shortfall) => ({ employeeId, shortfall }))),
  );

  assert.deepEqual(notices.map((notice) => notice.employeeId).sort(), ["emp-1", "emp-2"]);
  assert.ok(notices.every((notice) => notice.key === notices[0].key));
});

test("a notice keeps its key as the set's gaps change", () => {
  // Someone is added on the 1st, so that day is covered. The 2nd is still two
  // short, so the same notice stays, now describing only that day.
  const before = groupShortfallNotices(
    findOvertimeShortfalls(snapshot(), "2026-09-01").map((shortfall) => ({ employeeId: "emp-1", shortfall })),
  )[0];
  const after = groupShortfallNotices(
    findOvertimeShortfalls(
      snapshot({ assignments: [...staffed("2026-09-01", 2), ...staffed("2026-09-03", 2), ...staffed("2026-09-04", 2)] }),
      "2026-09-01",
    ).map((shortfall) => ({ employeeId: "emp-1", shortfall })),
  )[0];

  assert.equal(after.key, before.key);
  assert.equal(before.dates.length, 2);
  assert.equal(after.slotCount, 2);
  assert.deepEqual(after.dates, ["2026-09-02"]);
});

test("nothing open means no notice to keep", () => {
  const full = snapshot({
    assignments: ["2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04"].flatMap((date) => staffed(date, 2)),
  });

  assert.deepEqual(
    groupShortfallNotices(
      findOvertimeShortfalls(full, "2026-09-01").map((shortfall) => ({ employeeId: "emp-1", shortfall })),
    ),
    [],
  );
});

test("the notice key names the set, so two sets do not merge", () => {
  const keys = new Set(
    findOvertimeShortfalls(snapshot(), "2026-09-01").map((shortfall) =>
      buildShortfallNoticeKey({ scheduleId: shortfall.scheduleId, setStart: shortfall.setStart }),
    ),
  );

  assert.equal(keys.size, 1);
  assert.ok([...keys][0].startsWith("2026-09:schedule-1:"));
});
