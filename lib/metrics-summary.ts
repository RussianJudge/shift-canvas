import { parseOvertimeAssignmentNote } from "./overtime";
import { buildRosteredScheduleLookup, getEmployeeMap, shiftForDate } from "./scheduling";
import type { OvertimeClaim, SchedulerSnapshot, StoredAssignment, TimeCode } from "./types";
import {
  ALL_METRICS, FATIGUE_LOOKBACK_DAYS, METRIC_WINDOWS, NORMAL_FATIGUE_CYCLE,
  daysBetweenDateKeys, getWindowStart, metricsRange, shiftDateKey,
  type MetricOptions, type MetricsFilter, type WindowSummary,
} from "./metrics";

export type MetricCell = Pick<StoredAssignment, "employeeId" | "scheduleId" | "date" | "competencyId" | "timeCodeId" | "notes">;
export type MetricClaim = Pick<OvertimeClaim, "employeeId" | "scheduleId" | "date" | "competencyId">;

export function metricOptions(snapshot: SchedulerSnapshot): MetricOptions {
  return {
    month: snapshot.month,
    schedules: snapshot.schedules.map(({ id, name }) => ({ id, name })),
    competencies: snapshot.competencies.map(({ id, code, label, colorToken }) => ({ id, code, label, colorToken })),
    timeCodes: snapshot.timeCodes.map(({ id, code, label }) => ({ id, code, label })),
  };
}


type TeamMetric = {
  scheduleId: string;
  scheduleName: string;
  shiftFragilityMetrics: ShiftFragilityMetric[];
  incurredShifts: number;
  overtimeShifts: number;
  overtimeWorkers: number;
  topCompetencyCode: string | null;
  allOvertimePeople: Array<{
    employeeId: string;
    employeeName: string;
    claimedShifts: number;
  }>;
  topOvertimeCompetencies: Array<{
    competencyId: string;
    code: string;
    claimedShifts: number;
  }>;
  topOvertimePeople: Array<{
    employeeId: string;
    employeeName: string;
    claimedShifts: number;
  }>;
};

type ShiftFragilityMetric = {
  competencyId: string;
  code: string;
  colorToken: string;
  riskScore: number;
  overtimeClaims: number;
  recentWeight: number;
  qualifiedPeople: number;
  requiredStaff: number;
  lastClaimDate: string | null;
};

export type FatigueBand = "green" | "amber" | "red" | "critical";

type EmployeeFatigueMetric = {
  employeeId: string;
  employeeName: string;
  consecutiveShifts: number;
  band: FatigueBand;
  excessOverNormalCycle: number;
};

export type TeamFatigueMetric = {
  scheduleId: string;
  scheduleName: string;
  totalScheduledEmployees: number;
  greenCount: number;
  amberCount: number;
  redCount: number;
  criticalCount: number;
  highestStreak: number;
  countAboveNormalCycle: number;
  averageConsecutiveShifts: number;
  topEmployees: EmployeeFatigueMetric[];
};

type TeamTimeCodeMetric = {
  scheduleId: string;
  scheduleName: string;
  entryCount: number;
  peopleCount: number;
  topPeople: Array<{
    employeeId: string;
    employeeName: string;
    codedShifts: number;
  }>;
};

type OvertimeMetricEntry = {
  scheduleId: string;
  employeeId: string;
  competencyId: string | null;
  date: string;
};

/** Creates an inclusive UTC date list for streak scans. */
function getDateRange(startDate: string, endDate: string) {
  const days = daysBetweenDateKeys(startDate, endDate);

  return Array.from({ length: days + 1 }, (_, index) => shiftDateKey(startDate, index));
}

function getFatigueBand(consecutiveShifts: number): FatigueBand {
  if (consecutiveShifts <= 6) {
    return "green";
  }

  if (consecutiveShifts <= 12) {
    return "amber";
  }

  if (consecutiveShifts < 18) {
    return "red";
  }

  return "critical";
}

function isNonWorkingTimeCode(timeCode: TimeCode | undefined) {
  if (!timeCode) {
    return false;
  }

  return timeCode.workStatus === "off";
}

function isWorkingAssignment(assignment: MetricCell, timeCodeMap: Record<string, TimeCode>) {
  if (assignment.competencyId) {
    return true;
  }

  if (!assignment.timeCodeId) {
    return false;
  }

  return !isNonWorkingTimeCode(timeCodeMap[assignment.timeCodeId]);
}

/**
 * Converts schedule rows entered on a worker's rostered day off into overtime
 * metric events.
 *
 * Claimed overtime already has an `overtime_claims` row and an assignment row,
 * so those claim-backed assignment rows are skipped here. This keeps metrics
 * from double-counting normal claimed OT while still counting leader-entered
 * work that was keyed straight into the schedule.
 */
function getManualOffDayOvertimeEntries(
  snapshot: SchedulerSnapshot,
  assignmentHistory: MetricCell[],
  claimEntries: OvertimeMetricEntry[],
): OvertimeMetricEntry[] {
  const employeeMap = getEmployeeMap(snapshot.schedules);
  const scheduleMap = Object.fromEntries(
    snapshot.schedules.map((schedule) => [schedule.id, schedule]),
  );
  const timeCodeMap = Object.fromEntries(
    snapshot.timeCodes.map((timeCode) => [timeCode.id, timeCode]),
  ) as Record<string, TimeCode>;
  const claimKeys = new Set(
    claimEntries.map(
      (claim) => `${claim.scheduleId}:${claim.employeeId}:${claim.date}:${claim.competencyId ?? ""}`,
    ),
  );
  const rosteredScheduleId = buildRosteredScheduleLookup(
    Object.values(employeeMap),
    assignmentHistory,
  );

  const offDays = new Map<string, boolean>();
  return assignmentHistory.flatMap((assignment) => {
    const employee = employeeMap[assignment.employeeId];
    // The crew they were on that day, not the one they are on now: a transfer
    // would otherwise turn every shift worked on the old crew into overtime.
    const rosterSchedule =
      scheduleMap[
        rosteredScheduleId(assignment.employeeId, assignment.date, assignment.scheduleId) ?? ""
      ];

    if (!employee || !rosterSchedule) {
      return [];
    }

    const key = rosterSchedule.id + ":" + assignment.date;
    if (!offDays.has(key)) {
      offDays.set(key, shiftForDate(rosterSchedule, assignment.date) === "OFF");
    }
    if (!offDays.get(key)) {
      return [];
    }

    if (!isWorkingAssignment(assignment, timeCodeMap)) {
      return [];
    }

    const claimKey = `${assignment.scheduleId}:${assignment.employeeId}:${assignment.date}:${assignment.competencyId ?? ""}`;

    if (
      claimKeys.has(claimKey) ||
      assignment.notes?.startsWith("OT|") ||
      assignment.notes?.startsWith("MUT|")
    ) {
      return [];
    }

    return [
      {
        scheduleId: assignment.scheduleId ?? employee.scheduleId,
        employeeId: assignment.employeeId,
        competencyId: assignment.competencyId,
        date: assignment.date,
      },
    ];
  });
}

/** Builds the overtime events used by metrics cards from claims plus manual schedule work. */
export function getOvertimeMetricEntries(
  snapshot: SchedulerSnapshot,
  overtimeClaims: MetricClaim[],
  assignmentHistory: MetricCell[],
) {
  const employeeMap = getEmployeeMap(snapshot.schedules);
  const overtimeAssignmentCoverageIndex = assignmentHistory.reduce<Record<string, string | null>>(
    (index, assignment) => {
      if (!assignment.scheduleId || !assignment.notes?.startsWith("OT|")) {
        return index;
      }

      index[`${assignment.scheduleId}:${assignment.employeeId}:${assignment.date}`] =
        parseOvertimeAssignmentNote(assignment.notes).coverageCompetencyId;

      return index;
    },
    {},
  );
  const claimEntries = overtimeClaims.flatMap<OvertimeMetricEntry>((claim) => {
    const metricScheduleId = claim.scheduleId ?? employeeMap[claim.employeeId]?.scheduleId;

    if (!metricScheduleId) {
      return [];
    }

    return [
      {
        scheduleId: metricScheduleId,
        employeeId: claim.employeeId,
        competencyId:
          overtimeAssignmentCoverageIndex[`${metricScheduleId}:${claim.employeeId}:${claim.date}`] ??
          claim.competencyId,
        date: claim.date,
      },
    ];
  });

  return [
    ...claimEntries,
    ...getManualOffDayOvertimeEntries(snapshot, assignmentHistory, claimEntries),
  ];
}

/** Summarizes one chosen time code across teams for the selected history window. */
export function getTeamTimeCodeMetrics(
  snapshot: SchedulerSnapshot,
  assignmentHistory: MetricCell[],
  timeCodeId: string,
): TeamTimeCodeMetric[] {
  const employeeMap = getEmployeeMap(snapshot.schedules);
  const matchingAssignments = assignmentHistory.filter(
    (assignment) => assignment.timeCodeId === timeCodeId,
  );

  return snapshot.schedules.map((schedule) => {
    const scheduleAssignments = matchingAssignments.filter((assignment) => {
      return (assignment.scheduleId ?? employeeMap[assignment.employeeId]?.scheduleId) === schedule.id;
    });

    const countsByEmployee = scheduleAssignments.reduce<Record<string, number>>((counts, assignment) => {
      counts[assignment.employeeId] = (counts[assignment.employeeId] ?? 0) + 1;
      return counts;
    }, {});

    const topPeople = Object.entries(countsByEmployee)
      .map(([employeeId, codedShifts]) => ({
        employeeId,
        employeeName: employeeMap[employeeId]?.name ?? employeeId,
        codedShifts,
      }))
      .sort(
        (left, right) =>
          right.codedShifts - left.codedShifts ||
          left.employeeName.localeCompare(right.employeeName),
      )
      .slice(0, 3);

    return {
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      entryCount: scheduleAssignments.length,
      peopleCount: Object.keys(countsByEmployee).length,
      topPeople,
    };
  });
}

export function getTeamFatigueMetrics({
  snapshot,
  assignmentHistory,
  overtimeHistory,
  month,
}: {
  snapshot: SchedulerSnapshot;
  assignmentHistory: MetricCell[];
  overtimeHistory: MetricClaim[];
  month: string;
}): TeamFatigueMetric[] {
  const monthStart = month + "-01";
  const { recentStart, anchor } = metricsRange(month);
  const scanDates = getDateRange(shiftDateKey(monthStart, -FATIGUE_LOOKBACK_DAYS), anchor);
  const codes = Object.fromEntries(snapshot.timeCodes.map(code => [code.id, code]));
  // Explicit work beats an off code, which in turn overrides the rotation.
  const flags = new Map<string, boolean>();
  for (const row of assignmentHistory) {
    if (row.date < recentStart || row.date > anchor || !(row.timeCodeId || row.competencyId)) continue;
    const key = row.employeeId + ":" + row.date;
    if (!flags.get(key)) flags.set(key, isWorkingAssignment(row, codes));
  }
  for (const claim of overtimeHistory) {
    if (claim.date >= recentStart && claim.date <= anchor) flags.set(claim.employeeId + ":" + claim.date, true);
  }

  return snapshot.schedules.map((schedule) => {
    const defaults = scanDates.map(date => shiftForDate(schedule, date) !== "OFF");
    const employeeMetrics = schedule.employees.map<EmployeeFatigueMetric>((employee) => {
      let currentStreak = 0;
      let highestStreak = 0;

      for (const [index, date] of scanDates.entries()) {
        const workedDate = flags.get(employee.id + ":" + date) ?? defaults[index];
        currentStreak = workedDate ? currentStreak + 1 : 0;

        if (date >= monthStart) {
          highestStreak = Math.max(highestStreak, currentStreak);
        }
      }

      return {
        employeeId: employee.id,
        employeeName: employee.name,
        consecutiveShifts: highestStreak,
        band: getFatigueBand(highestStreak),
        excessOverNormalCycle: Math.max(0, highestStreak - NORMAL_FATIGUE_CYCLE),
      };
    });
    const bandCounts = employeeMetrics.reduce<Record<FatigueBand, number>>(
      (counts, employee) => {
        counts[employee.band] += 1;
        return counts;
      },
      { green: 0, amber: 0, red: 0, critical: 0 },
    );
    const topEmployees = [...employeeMetrics]
      .sort(
        (left, right) =>
          right.consecutiveShifts - left.consecutiveShifts ||
          left.employeeName.localeCompare(right.employeeName),
      )
      .slice(0, 3);
    const totalConsecutiveShifts = employeeMetrics.reduce(
      (total, employee) => total + employee.consecutiveShifts,
      0,
    );

    return {
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      totalScheduledEmployees: schedule.employees.length,
      greenCount: bandCounts.green,
      amberCount: bandCounts.amber,
      redCount: bandCounts.red,
      criticalCount: bandCounts.critical,
      highestStreak: topEmployees[0]?.consecutiveShifts ?? 0,
      countAboveNormalCycle: employeeMetrics.filter(
        (employee) => employee.consecutiveShifts > NORMAL_FATIGUE_CYCLE,
      ).length,
      averageConsecutiveShifts:
        employeeMetrics.length === 0 ? 0 : totalConsecutiveShifts / employeeMetrics.length,
      topEmployees,
    };
  });
}

export function getQualifications(snapshot: SchedulerSnapshot) {
  return snapshot.schedules.map(schedule => {
    const counts = new Map<string, number>();
    for (const employee of schedule.employees) {
      for (const id of new Set(employee.competencyIds)) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    const competencyMetrics = snapshot.competencies
      .map(({ id, code, colorToken }) => ({
        competencyId: id, code, colorToken, qualifiedPeople: counts.get(id) ?? 0,
      }))
      .sort((left, right) => right.qualifiedPeople - left.qualifiedPeople || left.code.localeCompare(right.code));
    return { scheduleId: schedule.id, scheduleName: schedule.name, competencyMetrics };
  });
}

export function getQualifiedPeople(snapshot: SchedulerSnapshot, teamId: string, competencyId: string) {
  const team = snapshot.schedules.find(s => s.id === teamId);
  if (!team || !snapshot.competencies.some(c => c.id === competencyId)) return [];
  return team.employees
    .filter(employee => employee.competencyIds.includes(competencyId))
    .map(({ id, name, role }) => ({ employeeId: id, employeeName: name, employeeRole: role }))
    .sort((a, b) => a.employeeName.localeCompare(b.employeeName) || a.employeeRole.localeCompare(b.employeeRole));
}

export function getTeamMetrics(
  snapshot: SchedulerSnapshot,
  overtimeEntries: OvertimeMetricEntry[],
  anchorDate: string,
  qualifications = getQualifications(snapshot),
): TeamMetric[] {
  const employeeMap = getEmployeeMap(snapshot.schedules);
  const competencyMap = Object.fromEntries(snapshot.competencies.map(c => [c.id, c]));
  const employees = new Map<string, Record<string, number>>();
  const incurred = new Map<string, number>();
  const posts = new Map<string, Map<string, { count: number; weight: number; last: string }>>();
  for (const claim of overtimeEntries) {
    const employee = employeeMap[claim.employeeId];
    if (!employee) continue;
    const people = employees.get(employee.scheduleId) ?? {};
    people[employee.id] = (people[employee.id] ?? 0) + 1;
    employees.set(employee.scheduleId, people);
    incurred.set(claim.scheduleId, (incurred.get(claim.scheduleId) ?? 0) + 1);
    if (!claim.competencyId) continue;
    const team = posts.get(claim.scheduleId) ?? new Map();
    const post = team.get(claim.competencyId) ?? { count: 0, weight: 0, last: "" };
    post.count++;
    post.weight += Math.max(0.25, 1 - daysBetweenDateKeys(claim.date, anchorDate) / 365);
    if (claim.date > post.last) post.last = claim.date;
    team.set(claim.competencyId, post);
    posts.set(claim.scheduleId, team);
  }

  return qualifications.map(({ scheduleId, scheduleName, competencyMetrics }) => {
    const byPost = posts.get(scheduleId);
    const overtimeCounts = Object.fromEntries(Array.from(byPost ?? [], ([id, post]) => [id, post.count]));
    const topOvertimeCompetencyId =
      Object.entries(overtimeCounts).sort((left, right) => right[1] - left[1])[0]?.[0] ?? null;

    const topCompetencyCode =
      (topOvertimeCompetencyId ? competencyMap[topOvertimeCompetencyId]?.code : null) ?? null;

    const topOvertimeCompetencies = Object.entries(overtimeCounts)
      .map(([competencyId, claimedShifts]) => ({
        competencyId,
        code: competencyMap[competencyId]?.code ?? competencyId,
        claimedShifts,
      }))
      .sort(
        (left, right) =>
          right.claimedShifts - left.claimedShifts ||
          left.code.localeCompare(right.code),
      )
      .slice(0, 3);

    const overtimePeopleCounts = employees.get(scheduleId) ?? {};
    const topOvertimePeople = Object.entries(overtimePeopleCounts)
      .map(([employeeId, claimedShifts]) => ({
        employeeId,
        employeeName: employeeMap[employeeId]?.name ?? employeeId,
        claimedShifts,
      }))
      .sort(
        (left, right) =>
          right.claimedShifts - left.claimedShifts ||
          left.employeeName.localeCompare(right.employeeName),
      );

    const shiftFragilityMetrics = competencyMetrics
      .map(({ competencyId, qualifiedPeople }) => {
        const competency = competencyMap[competencyId];
        const post = byPost?.get(competencyId);
        const requiredStaff = Math.max(1, competency.requiredStaff);
        const lastClaimDate = post?.last ?? null;
        const recentWeight = post?.weight ?? 0;
        const coverageRatio = qualifiedPeople / requiredStaff;
        const depthMultiplier =
          qualifiedPeople === 0
            ? 3
            : coverageRatio < 1
            ? 2.4
            : coverageRatio < 1.5
            ? 1.8
            : coverageRatio < 2
            ? 1.35
            : 1;

        return {
          competencyId: competency.id,
          code: competency.code,
          colorToken: competency.colorToken,
          riskScore: recentWeight * depthMultiplier,
          overtimeClaims: post?.count ?? 0,
          recentWeight,
          qualifiedPeople,
          requiredStaff,
          lastClaimDate,
        } satisfies ShiftFragilityMetric;
      })
      .filter((metric) => metric.overtimeClaims > 0)
      .sort(
        (left, right) =>
          right.riskScore - left.riskScore ||
          right.overtimeClaims - left.overtimeClaims ||
          left.code.localeCompare(right.code),
      )
      .slice(0, 3);

    return {
      scheduleId,
      scheduleName,
      shiftFragilityMetrics,
      incurredShifts: incurred.get(scheduleId) ?? 0,
      // The existing card header and personnel modal refer to home-team shifts.
      overtimeShifts: topOvertimePeople.reduce((total, person) => total + person.claimedShifts, 0),
      overtimeWorkers: topOvertimePeople.length,
      topCompetencyCode,
      allOvertimePeople: topOvertimePeople,
      topOvertimeCompetencies,
      topOvertimePeople: topOvertimePeople.slice(0, 3),
    };
  });
}


export type MetricsHistory = { assignments: MetricCell[]; claims: MetricClaim[] };

function perWindow<T>(month: string, build: (start: string, end: string) => T): WindowSummary<T> {
  const { anchor, start } = metricsRange(month);
  const results = new Map<string, T>();
  const windows = {} as WindowSummary<T>;
  for (const window of METRIC_WINDOWS) {
    const from = getWindowStart(anchor, window);
    const lower = from < start ? start : from;
    if (!results.has(lower)) results.set(lower, build(lower, anchor));
    windows[window] = results.get(lower)!;
  }
  return windows;
}

export function overtimeTeams(
  snapshot: SchedulerSnapshot, history: MetricsHistory, start: string, end: string,
  filter: MetricsFilter, qualifications = getQualifications(snapshot),
) {
  // Roster transfer inference uses the first current-crew assignment *within this window*.
  const inside = (row: { date: string }) => row.date >= start && row.date <= end;
  const events = getOvertimeMetricEntries(snapshot, history.claims.filter(inside), history.assignments.filter(inside));
  const visible = events.filter(event =>
    (!filter.teams || filter.teams.includes(event.scheduleId)) &&
    (!filter.competencies || !event.competencyId || filter.competencies.includes(event.competencyId))
  );
  return getTeamMetrics(snapshot, visible, end, qualifications)
    .filter(team => !filter.teams || filter.teams.includes(team.scheduleId));
}

export function overtimeSummary(
  snapshot: SchedulerSnapshot, history: MetricsHistory, filter = ALL_METRICS,
  qualifications = getQualifications(snapshot),
) {
  return perWindow(snapshot.month, (start, end) =>
    overtimeTeams(snapshot, history, start, end, filter, qualifications)
      .map(({ allOvertimePeople, ...card }) => card)
  );
}

export function timeCodeSummary(snapshot: SchedulerSnapshot, history: MetricsHistory) {
  return perWindow(snapshot.month, (start, end) => {
    const grouped = new Map<string, MetricCell[]>();
    for (const row of history.assignments) {
      if (!row.timeCodeId || row.date < start || row.date > end) continue;
      const list = grouped.get(row.timeCodeId) ?? [];
      list.push(row);
      grouped.set(row.timeCodeId, list);
    }
    return Object.fromEntries(snapshot.timeCodes.map(code =>
      [code.id, getTeamTimeCodeMetrics(snapshot, grouped.get(code.id) ?? [], code.id)]
    ));
  });
}

export type QualificationSummary = ReturnType<typeof getQualifications>;
export type OvertimeSummary = ReturnType<typeof overtimeSummary>;
export type TimeCodeSummary = ReturnType<typeof timeCodeSummary>;
