import type {
  CompletedSet,
  Competency,
  Employee,
  Schedule,
  SchedulerSnapshot,
  ShiftKind,
  StoredAssignment,
  TimeCode,
} from "./types";

/**
 * Pure scheduling and calendar helpers shared across server and client code.
 *
 * This file deliberately stays side-effect free so the same logic can drive:
 * - server snapshot generation
 * - schedule page rendering
 * - overtime packaging
 * - completed-set bookkeeping
 */
export interface MonthDay {
  date: string;
  dayNumber: number;
  dayName: string;
  isWeekend: boolean;
}

export interface WeekDay extends MonthDay {
  isOutsideMonth: boolean;
}

export interface ScheduleWeek {
  key: string;
  start: string;
  end: string;
  days: WeekDay[];
}

/** Removes blanks, de-duplicates dates, and sorts them into stable order. */
export function uniqueSortedDates(dates: string[]) {
  return Array.from(new Set(dates.filter(Boolean))).sort();
}

/** Converts a calendar day into a UTC day number so date math stays timezone-safe. */
function toUtcDayNumber(isoDate: string) {
  const [year, month, day] = isoDate.split("-").map(Number);
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

/** Shifts a `YYYY-MM` month key forward/backward by whole months. */
export function shiftMonthKey(monthKey: string, delta: number) {
  const [year, month] = monthKey.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, month - 1 + delta, 1));

  return `${shifted.getUTCFullYear()}-${String(shifted.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Returns the current month key in the caller's business timezone. */
/**
 * Today's `YYYY-MM-DD` in a given zone.
 *
 * Server-side companion to `useBusinessToday`, so a page can render the right
 * day on the first pass instead of showing the first of the month until the
 * client corrects it. The hook still runs and wins, which keeps a page left
 * open across midnight honest.
 */
export function getCurrentDateKey(timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export function getCurrentMonthKey(timeZone: string) {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
  });

  const parts = formatter.formatToParts(new Date());
  const year = parts.find((part) => part.type === "year")?.value ?? "2026";
  const month = parts.find((part) => part.type === "month")?.value ?? "01";

  return `${year}-${month}`;
}

/** Human-friendly month label used throughout the UI. */
export function formatMonthLabel(monthKey: string) {
  const [year, month] = monthKey.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, 1));

  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
}

/**
 * Resolves where a schedule sits in its repeating pattern on a calendar date.
 *
 * The schedule start date is treated as the first DAY in the cycle, and all
 * math is done in UTC day numbers to avoid local-time drift.
 */
export function shiftForDate(schedule: Pick<Schedule, "startDate" | "dayShiftDays" | "nightShiftDays" | "offDays">, isoDate: string) {
  const pattern: ShiftKind[] = [
    ...Array.from({ length: schedule.dayShiftDays }, () => "DAY" as const),
    ...Array.from({ length: schedule.nightShiftDays }, () => "NIGHT" as const),
    ...Array.from({ length: schedule.offDays }, () => "OFF" as const),
  ];

  if (pattern.length === 0) {
    return "OFF";
  }

  // The start date is the first DAY cell in the pattern, so compare pure calendar
  // days instead of local timestamps to avoid off-by-one rotation drift.
  const dayDelta = toUtcDayNumber(isoDate) - toUtcDayNumber(schedule.startDate);
  const index = ((dayDelta % pattern.length) + pattern.length) % pattern.length;

  return pattern[index];
}

/**
 * Resolves which crew an employee was rostered to on a given date.
 *
 * `employees.schedule_id` records only the current crew and nothing records
 * when someone moved, so asking "was this a rostered day off?" against the
 * current crew misreads every shift worked before a transfer: the crews run
 * offset rotations, so the old crew's working days land on the new crew's off
 * days and read as overtime.
 *
 * With no transfer history to consult, the employee's first assignment on their
 * current crew stands in for the move. Dates from there on belong to the
 * current crew; earlier ones belong to whichever crew the row itself was
 * written against. An employee borrowed onto another crew keeps working their
 * own, so their rows on it bracket the loan and the borrowed day still resolves
 * to the current crew.
 *
 * The one case this reads wrong is a borrowed day on the crew someone is about
 * to join, worked before the move: it pulls the move date earlier, and the
 * remaining days on the old crew then look like overtime.
 */
export function buildRosteredScheduleLookup(
  employees: Pick<Employee, "id" | "scheduleId">[],
  assignments: Pick<StoredAssignment, "employeeId" | "scheduleId" | "date">[],
) {
  const currentScheduleByEmployee = new Map(employees.map((employee) => [employee.id, employee.scheduleId]));
  const joinedCurrentOn = new Map<string, string>();

  for (const assignment of assignments) {
    if (!assignment.scheduleId || assignment.scheduleId !== currentScheduleByEmployee.get(assignment.employeeId)) {
      continue;
    }

    const earliest = joinedCurrentOn.get(assignment.employeeId);

    if (!earliest || assignment.date < earliest) {
      joinedCurrentOn.set(assignment.employeeId, assignment.date);
    }
  }

  return function rosteredScheduleId(employeeId: string, date: string, assignmentScheduleId?: string | null) {
    const current = currentScheduleByEmployee.get(employeeId) ?? null;
    const joined = joinedCurrentOn.get(employeeId);

    if (joined && date >= joined) {
      return current;
    }

    return assignmentScheduleId ?? current;
  };
}

/** Returns the previous calendar date in `YYYY-MM-DD` format. */
export function getPreviousDate(isoDate: string) {
  const [year, month, day] = isoDate.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

/**
 * Checks whether a worker already worked a night shift on the previous calendar
 * day, which should trigger a next-day DAY overtime confirmation.
 */
export function hasWorkedNightBeforeDate(
  employee: Employee,
  employeeSchedule: Pick<Schedule, "startDate" | "dayShiftDays" | "nightShiftDays" | "offDays">,
  snapshot: Pick<SchedulerSnapshot, "assignments" | "subScheduleAssignments">,
  isoDate: string,
) {
  const previousDate = getPreviousDate(isoDate);
  const homeShiftKind = shiftForDate(employeeSchedule, previousDate);

  const hasNightMainAssignment = snapshot.assignments.some(
    (assignment) =>
      assignment.employeeId === employee.id &&
      assignment.date === previousDate &&
      assignment.shiftKind === "NIGHT" &&
      Boolean(assignment.competencyId || assignment.timeCodeId),
  );

  if (hasNightMainAssignment) {
    return true;
  }

  const hasNightSubScheduleAssignment =
    snapshot.subScheduleAssignments.some(
      (assignment) =>
        assignment.employeeId === employee.id &&
        assignment.date === previousDate &&
        Boolean(assignment.competencyId || assignment.timeCodeId),
    ) && homeShiftKind === "NIGHT";

  return hasNightSubScheduleAssignment || homeShiftKind === "NIGHT";
}

export function needsNightBeforeFirstDayShiftConfirmation(
  employee: Employee,
  employeeSchedule: Pick<Schedule, "startDate" | "dayShiftDays" | "nightShiftDays" | "offDays">,
  snapshot: Pick<SchedulerSnapshot, "assignments" | "subScheduleAssignments">,
  dates: string[],
  shiftKind: ShiftKind,
) {
  return shiftKind === "DAY" && dates[0]
    ? hasWorkedNightBeforeDate(employee, employeeSchedule, snapshot, dates[0])
    : false;
}

const weekdayFormatter = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" });

/** Returns the visible calendar grid for a single month. */
export function getMonthDays(monthKey: string): MonthDay[] {
  const [year, month] = monthKey.split("-").map(Number);
  const daysInMonth = new Date(year, month, 0).getDate();

  return Array.from({ length: daysInMonth }, (_, index) => {
    const date = new Date(Date.UTC(year, month - 1, index + 1));
    const isoDate = date.toISOString().slice(0, 10);
    const weekday = date.getUTCDay();

    return {
      date: isoDate,
      dayNumber: index + 1,
      dayName: weekdayFormatter.format(date),
      isWeekend: weekday === 0 || weekday === 6,
    };
  });
}

/**
 * Monday-to-Sunday weeks covering the visible month.
 *
 * Week view reads the month snapshot the page already loaded rather than
 * fetching its own range, so a week that straddles a month boundary carries
 * days the snapshot does not cover. Those are flagged `isOutsideMonth` and the
 * grid renders them read-only — an empty editable cell there would claim the
 * employee has no shift when the data simply was not loaded.
 */
export function getWeeksForMonth(monthKey: string): ScheduleWeek[] {
  const monthDays = getMonthDays(monthKey);
  const first = monthDays[0];

  if (!first) {
    return [];
  }

  const firstDate = new Date(`${first.date}T00:00:00Z`);
  // getUTCDay is 0 for Sunday; shift so Monday is the first column.
  const mondayOffset = (firstDate.getUTCDay() + 6) % 7;
  const firstMonday = new Date(firstDate);
  firstMonday.setUTCDate(firstDate.getUTCDate() - mondayOffset);

  const lastDate = new Date(`${monthDays[monthDays.length - 1].date}T00:00:00Z`);
  const weeks: ScheduleWeek[] = [];

  for (let cursor = firstMonday; cursor <= lastDate; cursor.setUTCDate(cursor.getUTCDate() + 7)) {
    const days = Array.from({ length: 7 }, (_, index) => {
      const date = new Date(cursor);
      date.setUTCDate(cursor.getUTCDate() + index);
      const isoDate = date.toISOString().slice(0, 10);
      const weekday = date.getUTCDay();

      return {
        date: isoDate,
        dayNumber: date.getUTCDate(),
        dayName: weekdayFormatter.format(date),
        isWeekend: weekday === 0 || weekday === 6,
        isOutsideMonth: isoDate.slice(0, 7) !== monthKey,
      };
    });

    weeks.push({ key: days[0].date, start: days[0].date, end: days[6].date, days });
  }

  return weeks;
}

/** Index of the week containing `isoDate`, or -1 when it falls outside. */
export function findWeekIndexForDate(weeks: ScheduleWeek[], isoDate: string | null) {
  if (!isoDate) {
    return -1;
  }

  return weeks.findIndex((week) => isoDate >= week.start && isoDate <= week.end);
}

/** Expands the visible month into a small window used for cross-month sets. */
export function getExtendedMonthDays(monthKey: string, monthsBefore = 1, monthsAfter = 1) {
  return Array.from({ length: monthsBefore + monthsAfter + 1 }, (_, index) =>
    shiftMonthKey(monthKey, index - monthsBefore),
  ).flatMap((key) => getMonthDays(key));
}

/** Lists every month touched by a date range, inclusive. */
export function getMonthKeysForDateRange(startDate: string, endDate: string) {
  const startMonth = startDate.slice(0, 7);
  const endMonth = endDate.slice(0, 7);
  const months = [startMonth];

  while (months[months.length - 1] !== endMonth) {
    months.push(shiftMonthKey(months[months.length - 1], 1));
  }

  return months;
}

/** Finds the contiguous worked block that contains a selected anchor day. */
export function getWorkedSetDays(
  schedule: Pick<Schedule, "startDate" | "dayShiftDays" | "nightShiftDays" | "offDays"> | null,
  monthDays: Array<Pick<MonthDay, "date">>,
  anchorDate: string | null,
) {
  if (!schedule || !anchorDate) {
    return [];
  }

  const anchorIndex = monthDays.findIndex((day) => day.date === anchorDate);

  if (anchorIndex === -1 || shiftForDate(schedule, anchorDate) === "OFF") {
    return [];
  }

  let startIndex = anchorIndex;
  let endIndex = anchorIndex;

  while (startIndex > 0 && shiftForDate(schedule, monthDays[startIndex - 1].date) !== "OFF") {
    startIndex -= 1;
  }

  while (
    endIndex < monthDays.length - 1 &&
    shiftForDate(schedule, monthDays[endIndex + 1].date) !== "OFF"
  ) {
    endIndex += 1;
  }

  return monthDays.slice(startIndex, endIndex + 1);
}

/**
 * The date range a month's rosters need, including the sets that straddle it.
 *
 * A set running across a month boundary still has to be read whole, or its
 * coverage is counted against a truncated set. Reading the two neighbouring
 * months entire is the blunt way to guarantee that; this is the exact way —
 * the month plus only the days of the sets its first and last day belong to.
 *
 * Several schedules union to the widest straddle, because the crews run offset
 * rotations and a window that fits one can cut another's set in half.
 */
export function getSetAwareDateBounds(
  month: string,
  schedules: Array<Pick<Schedule, "startDate" | "dayShiftDays" | "nightShiftDays" | "offDays">>,
) {
  const visibleMonthDays = getMonthDays(month);
  const firstVisibleDay = visibleMonthDays[0]?.date ?? `${month}-01`;
  const lastVisibleDay = visibleMonthDays[visibleMonthDays.length - 1]?.date ?? firstVisibleDay;

  if (schedules.length === 0) {
    return { monthStart: firstVisibleDay, monthEnd: lastVisibleDay };
  }

  const extendedMonthDays = getExtendedMonthDays(month);
  const boundaryDates = schedules.flatMap((schedule) =>
    [
      ...getWorkedSetDays(schedule, extendedMonthDays, firstVisibleDay),
      ...getWorkedSetDays(schedule, extendedMonthDays, lastVisibleDay),
    ].map((day) => day.date),
  );

  return {
    monthStart: [firstVisibleDay, ...boundaryDates].sort()[0] ?? firstVisibleDay,
    monthEnd: [lastVisibleDay, ...boundaryDates].sort().at(-1) ?? lastVisibleDay,
  };
}

/** Unique key for a month-scoped completed-set row. */
export function createCompletedSetKey(
  scheduleId: string,
  month: string,
  startDate: string,
  endDate: string,
) {
  return `${scheduleId}:${month}:${startDate}:${endDate}`;
}

export function createCompletedSetKeyFromEntry(entry: CompletedSet) {
  return createCompletedSetKey(entry.scheduleId, entry.month, entry.startDate, entry.endDate);
}

/** Unique key for a completed set by its real date range, regardless of month rows. */
export function createSetRangeKey(scheduleId: string, startDate: string, endDate: string) {
  return `${scheduleId}:${startDate}:${endDate}`;
}

export function createSetRangeKeyFromEntry(entry: CompletedSet) {
  return createSetRangeKey(entry.scheduleId, entry.startDate, entry.endDate);
}

/** Checks whether a full worked set has been marked complete already. */
export function isCompletedSetRange(
  completedSets: CompletedSet[],
  scheduleId: string,
  startDate: string,
  endDate: string,
) {
  const rangeKey = createSetRangeKey(scheduleId, startDate, endDate);

  return completedSets.some((entry) => createSetRangeKeyFromEntry(entry) === rangeKey);
}

export function isCompletedSetCoveringDates(
  completedSets: CompletedSet[],
  scheduleId: string,
  dates: string[],
) {
  if (dates.length === 0) {
    return false;
  }

  return completedSets.some(
    (entry) =>
      entry.scheduleId === scheduleId &&
      dates.every((date) => date >= entry.startDate && date <= entry.endDate),
  );
}

/** Returns the month-local dates that belong to completed sets for one schedule. */
export function getCompletedSetDatesForMonth(
  completedSets: CompletedSet[],
  scheduleId: string,
  monthDays: Array<Pick<MonthDay, "date">>,
) {
  const dates = new Set<string>();

  for (const completedSet of completedSets) {
    if (completedSet.scheduleId !== scheduleId) {
      continue;
    }

    for (const day of monthDays) {
      if (day.date >= completedSet.startDate && day.date <= completedSet.endDate) {
        dates.add(day.date);
      }
    }
  }

  return dates;
}

/**
 * Applies or removes a completed-set range while also cleaning out overlapping
 * legacy/truncated rows. The UI uses this for optimistic updates.
 */
export function toggleCompletedSetEntries(
  completedSets: CompletedSet[],
  scheduleId: string,
  startDate: string,
  endDate: string,
  isComplete: boolean,
) {
  const remainingEntries = completedSets.filter(
    (entry) =>
      !(
        entry.scheduleId === scheduleId &&
        entry.startDate <= endDate &&
        entry.endDate >= startDate
      ),
  );

  if (!isComplete) {
    return remainingEntries;
  }

  return [
    ...remainingEntries,
    ...getMonthKeysForDateRange(startDate, endDate).map((month) => ({
      scheduleId,
      month,
      startDate,
      endDate,
    })),
  ];
}

/** Small deterministic helper used where a fallback post suggestion is needed. */
export function getSuggestedCompetencyId(employee: Pick<Employee, "id" | "competencyIds">, isoDate: string) {
  if (employee.competencyIds.length === 0) {
    return null;
  }

  const epochReference = Date.UTC(2026, 0, 1);
  const employeeOffset = employee.id
    .split("")
    .reduce((sum, character) => sum + character.charCodeAt(0), 0);
  const dayOffset = Math.floor((new Date(`${isoDate}T00:00:00Z`).getTime() - epochReference) / 86_400_000);

  return employee.competencyIds[(dayOffset + employeeOffset) % employee.competencyIds.length];
}

/** Converts persisted assignment rows into O(1) lookup shape for UI logic. */
export function buildAssignmentIndex(assignments: StoredAssignment[]) {
  return assignments.reduce<Record<string, { competencyId: string | null; timeCodeId: string | null; notes: string | null }>>(
    (index, assignment) => {
      if (!assignment.scheduleId) {
        return index;
      }

      index[createAssignmentKey(assignment.scheduleId, assignment.employeeId, assignment.date)] = {
        competencyId: assignment.competencyId,
        timeCodeId: assignment.timeCodeId,
        notes: assignment.notes ?? null,
      };
      return index;
    },
    {},
  );
}

/** Stable key shared by server and client for assignment lookups. */
export function createAssignmentKey(scheduleId: string, employeeId: string, date: string) {
  return `${scheduleId}:${employeeId}:${date}`;
}

/** Parses the shared assignment lookup key back into schedule/employee/date parts. */
export function parseAssignmentKey(key: string) {
  const [scheduleId, employeeId, date] = key.split(":");

  if (!scheduleId || !employeeId || !date) {
    return null;
  }

  return {
    scheduleId,
    employeeId,
    date,
  };
}

/** Finds one schedule from the current snapshot, falling back to the first entry. */
export function getScheduleById<T extends { id: string }>(snapshot: { schedules: T[] }, scheduleId: string) {
  return snapshot.schedules.find((schedule) => schedule.id === scheduleId) ?? snapshot.schedules[0];
}

/** Builds an id lookup so UI code can resolve competency metadata quickly. */
export function getCompetencyMap(competencies: Competency[]) {
  return competencies.reduce<Record<string, Competency>>((map, competency) => {
    map[competency.id] = competency;
    return map;
  }, {});
}

/** Builds an id lookup for time codes used throughout scheduler and metrics UIs. */
export function getTimeCodeMap(timeCodes: TimeCode[]) {
  return timeCodes.reduce<Record<string, TimeCode>>((map, timeCode) => {
    map[timeCode.id] = timeCode;
    return map;
  }, {});
}

/** Flattens all shift rosters into a single employee lookup keyed by employee id. */
export function getEmployeeMap<T extends { id: string }>(schedules: { employees: T[] }[]) {
  return schedules.flatMap((schedule) => schedule.employees).reduce<Record<string, T>>((map, employee) => {
    map[employee.id] = employee;
    return map;
  }, {});
}
