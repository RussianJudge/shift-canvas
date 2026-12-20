import { parseOvertimeAssignmentNote } from "@/lib/overtime";
import { buildOvertimeAssignmentCounts, buildOvertimeClaimIndex } from "@/lib/overtime-indexes";
import {
  buildOvertimeConflicts,
  describeOvertimeBlocker,
  findOvertimeBlocker,
  isPostingInThePast,
} from "@/lib/overtime-eligibility";
import {
  buildCompletedSetCoverage,
  getOpenSlotDates,
} from "@/lib/overtime-shortfalls";
import {
  buildAssignmentIndex,
  createAssignmentKey,
  getEmployeeMap,
  getScheduleById,
  needsNightBeforeFirstDayShiftConfirmation,
} from "@/lib/scheduling";
import type { Employee, SchedulerSnapshot, ShiftKind } from "@/lib/types";

export type OvertimeTargetMode = "main" | "sub";

/**
 * Overtime board for packaging claimable work into one operational queue.
 *
 * Postings come from two sources:
 * - auto-derived shortages on completed sets
 * - leader/admin-authored manual postings
 *
 * Each posting can either represent:
 * - a direct claim for the missing competency, or
 * - a swap path where the claimant takes one post and an on-team worker slides
 *   into the originally missing post.
 */
export type OvertimePosting = {
  id: string;
  source: "auto" | "manual";
  targetMode: OvertimeTargetMode;
  scheduleId: string | null;
  subScheduleId: string | null;
  scheduleName: string;
  shiftKind: Exclude<ShiftKind, "OFF">;
  competencyId: string | null;
  timeCodeId: string | null;
  assignmentKey: string;
  slotCount: number;
  competencyCode: string;
  competencyLabel: string;
  coverageCompetencyId: string | null;
  coverageCompetencyCode: string;
  coverageCompetencyLabel: string;
  colorToken: string;
  dates: string[];
  staffedPeople: number;
  requiredStaff: number;
  openShifts: number;
  manualPostingId: string | null;
  claimedEmployeeId: string | null;
  claimedByName: string | null;
  claimedEmployeeIds: string[];
  claimedByNames: string[];
  swapEmployeeId: string | null;
  swapEmployeeName: string | null;
};

function safePostingText(value: string, fallback: string) {
  return value.startsWith("OT|") ? fallback : value;
}

function sanitizePostingLabels(
  posting: OvertimePosting,
  competencyMap: Record<string, { code: string; label: string }>,
  timeCodeMap: Record<string, { code: string; label: string }>,
): OvertimePosting {
  const claimedAssignment = posting.competencyId
    ? competencyMap[posting.competencyId]
    : posting.timeCodeId
      ? timeCodeMap[posting.timeCodeId]
      : null;
  const coverageAssignment = posting.coverageCompetencyId
    ? competencyMap[posting.coverageCompetencyId]
    : posting.timeCodeId
      ? timeCodeMap[posting.timeCodeId]
      : null;

  return {
    ...posting,
    competencyCode: safePostingText(posting.competencyCode, claimedAssignment?.code ?? "Overtime"),
    competencyLabel: safePostingText(posting.competencyLabel, claimedAssignment?.label ?? "Overtime"),
    coverageCompetencyCode: safePostingText(
      posting.coverageCompetencyCode,
      coverageAssignment?.code ?? claimedAssignment?.code ?? "Overtime",
    ),
    coverageCompetencyLabel: safePostingText(
      posting.coverageCompetencyLabel,
      coverageAssignment?.label ?? claimedAssignment?.label ?? "Overtime",
    ),
  };
}

export function buildOvertimeAssignmentKey(competencyId: string | null, timeCodeId: string | null) {
  if (competencyId) {
    return `comp:${competencyId}`;
  }

  if (timeCodeId) {
    return `time:${timeCodeId}`;
  }

  return "";
}

function getCellSelection(
  employee: Employee,
  scheduleId: string,
  date: string,
  assignments: Record<string, { competencyId: string | null; timeCodeId: string | null }>,
) {
  return assignments[createAssignmentKey(scheduleId, employee.id, date)] ?? {
    competencyId: null,
    timeCodeId: null,
  };
}

export function getClaimStatus(
  employee: Employee | null,
  posting: OvertimePosting,
  snapshot: SchedulerSnapshot,
  today: string,
  conflicts: ReturnType<typeof buildOvertimeConflicts>,
) {
  // Workers can only claim OT that sits on their scheduled days off and does not
  // conflict with any existing assignment already on the calendar.
  if (!employee) {
    return { canClaim: false, blocking: false, reason: "Select an employee first." };
  }

  if (posting.claimedEmployeeIds.includes(employee.id)) {
    return { canClaim: true, blocking: false, reason: "You already claimed this posting." };
  }

  if (posting.openShifts === 0) {
    return { canClaim: false, blocking: false, reason: "This posting is fully claimed." };
  }

  if (isPostingInThePast(posting.dates, today)) {
    return { canClaim: false, blocking: false, reason: "These shifts have already been worked." };
  }

  // The blocking rules live in lib/overtime-eligibility so the server can apply
  // exactly the same ones when it decides who to notify about a new posting.
  const blocker = findOvertimeBlocker(employee, posting, snapshot, conflicts);

  if (blocker) {
    return { canClaim: false, blocking: true, reason: describeOvertimeBlocker(blocker) };
  }

  return { canClaim: true, blocking: false, reason: "Available to claim." };
}

export function needsTurnaroundConfirmation(employee: Employee | null, posting: OvertimePosting, snapshot: SchedulerSnapshot) {
  if (!employee) {
    return false;
  }

  return needsNightBeforeFirstDayShiftConfirmation(
    employee,
    getScheduleById(snapshot, employee.scheduleId),
    snapshot,
    posting.dates,
    posting.shiftKind,
  );
}

export function overtimeGroupKey(posting: OvertimePosting) {
  const targetId = posting.targetMode === "main" ? posting.scheduleId : posting.subScheduleId;
  return `${posting.targetMode}:${targetId}:${posting.shiftKind}:${posting.dates.join(",")}`;
}

function isDirectOvertimeOption(posting: OvertimePosting) {
  return (
    !posting.competencyId ||
    !posting.coverageCompetencyId ||
    posting.competencyId === posting.coverageCompetencyId
  );
}

export function getVisiblePostingsForEmployee(postings: OvertimePosting[], employee: Employee | null) {
  if (!employee) {
    return postings;
  }

  const hasDirectCompetencyMatch = postings.some(
    (posting) =>
      isDirectOvertimeOption(posting) &&
      posting.competencyId &&
      employee.competencyIds.includes(posting.competencyId),
  );

  return hasDirectCompetencyMatch ? postings.filter(isDirectOvertimeOption) : postings;
}

export function indexOvertimeBoard(snapshot: SchedulerSnapshot) {
  return {
    employeeMap: getEmployeeMap(snapshot.schedules),
    assignmentIndex: buildAssignmentIndex(snapshot.assignments),
    conflicts: buildOvertimeConflicts(snapshot),
    scheduleMap: Object.fromEntries(snapshot.schedules.map(schedule => [schedule.id, schedule])),
    subScheduleMap: Object.fromEntries(snapshot.subSchedules.map(schedule => [schedule.id, schedule])),
    competencyMap: Object.fromEntries(snapshot.competencies.map(competency => [competency.id, competency])),
    timeCodeMap: Object.fromEntries(snapshot.timeCodes.map(code => [code.id, code])),
  };
}

export function buildOvertimePostings(snapshot: SchedulerSnapshot, index: ReturnType<typeof indexOvertimeBoard>) {
  const { assignmentIndex, employeeMap, scheduleMap, subScheduleMap, competencyMap, timeCodeMap } = index;
  const nextPostings: OvertimePosting[] = [];
  const countAssignments = buildOvertimeAssignmentCounts(snapshot.assignments, snapshot.subScheduleAssignments);
  const claims = buildOvertimeClaimIndex(snapshot.overtimeClaims);

  for (const coverage of buildCompletedSetCoverage(snapshot, countAssignments)) {
    const { schedule, competency, maxMissing, staffedPeople } = coverage;
    const segment = { shiftKind: coverage.shiftKind };
    const setDates = coverage.dates;
    const claimDatesByEmployee = claims.datesByEmployee(schedule.id, competency.id, setDates);

    for (const [employeeId, orderedDates] of claimDatesByEmployee) {
      const claimEmployee = employeeMap[employeeId];
      const assignmentMeta = parseOvertimeAssignmentNote(
        assignmentIndex[createAssignmentKey(schedule.id, employeeId, orderedDates[0])]?.notes,
      );
      const coverageCompetencyId = assignmentMeta.coverageCompetencyId ?? competency.id;
      const coverageCompetency = competencyMap[coverageCompetencyId];
      const swapEmployeeId = assignmentMeta?.swapEmployeeId ?? null;
      const swapEmployee = swapEmployeeId ? employeeMap[swapEmployeeId] : null;
      let currentRun: string[] = [];

      const flushRun = () => {
        if (currentRun.length === 0) {
          return;
        }

        nextPostings.push({
          id: `claimed:${schedule.id}:${competency.id}:${employeeId}:${currentRun[0]}`,
          source: "auto",
          targetMode: "main",
          scheduleId: schedule.id,
          subScheduleId: null,
          scheduleName: schedule.name,
          shiftKind: segment.shiftKind,
          competencyId: competency.id,
          timeCodeId: null,
          assignmentKey: buildOvertimeAssignmentKey(competency.id, null),
          slotCount: 1,
          competencyCode: competency.code,
          competencyLabel: competency.label,
          coverageCompetencyId,
          coverageCompetencyCode: coverageCompetency?.code ?? competency.code,
          coverageCompetencyLabel: coverageCompetency?.label ?? competency.label,
          colorToken: competency.colorToken,
          dates: [...currentRun],
          staffedPeople,
          requiredStaff: competency.requiredStaff,
          openShifts: 0,
          manualPostingId: null,
          claimedEmployeeId: employeeId,
          claimedByName: claimEmployee?.name ?? "Unknown worker",
          claimedEmployeeIds: [employeeId],
          claimedByNames: [claimEmployee?.name ?? "Unknown worker"],
          swapEmployeeId,
          swapEmployeeName: swapEmployee?.name ?? null,
        });
        currentRun = [];
      };

      for (let index = 0; index < orderedDates.length; index += 1) {
        const date = orderedDates[index];
        const previousDate = orderedDates[index - 1];
        const currentDateIndex = setDates.indexOf(date);
        const previousDateIndex = previousDate ? setDates.indexOf(previousDate) : -1;

        if (previousDate && currentDateIndex !== previousDateIndex + 1) {
          flushRun();
        }

        currentRun.push(date);
      }

      flushRun();
    }

    for (let slotIndex = 0; slotIndex < maxMissing; slotIndex += 1) {
      const postingDates = getOpenSlotDates(coverage, slotIndex);

      if (postingDates.length === 0) {
        continue;
      }
      const swapCandidates = schedule.employees.reduce<
        Record<string, { employeeId: string; employeeName: string; competencyId: string }>
      >((map, teamEmployee) => {
        if (!teamEmployee.competencyIds.includes(competency.id)) {
          return map;
        }

        const assignedCompetencyIds = postingDates.reduce<string[]>((ids, date) => {
          const selection = getCellSelection(teamEmployee, schedule.id, date, assignmentIndex);

          if (selection.competencyId) {
            ids.push(selection.competencyId);
          }

          return ids;
        }, []);

        if (assignedCompetencyIds.length !== postingDates.length) {
          return map;
        }

        const offeredCompetencyId = assignedCompetencyIds[0];

        if (
          !offeredCompetencyId ||
          offeredCompetencyId === competency.id ||
          assignedCompetencyIds.some((assignedCompetencyId) => assignedCompetencyId !== offeredCompetencyId)
        ) {
          return map;
        }

        if (map[offeredCompetencyId]) {
          return map;
        }

        map[offeredCompetencyId] = {
          employeeId: teamEmployee.id,
          employeeName: teamEmployee.name,
          competencyId: offeredCompetencyId,
        };

        return map;
      }, {});

      const candidateEntries = Object.values(swapCandidates);

      nextPostings.push({
        id: `${schedule.id}:${competency.id}:${postingDates[0]}:${slotIndex}`,
        source: "auto",
        targetMode: "main",
        scheduleId: schedule.id,
        subScheduleId: null,
        scheduleName: schedule.name,
        shiftKind: segment.shiftKind,
        competencyId: competency.id,
        timeCodeId: null,
        assignmentKey: buildOvertimeAssignmentKey(competency.id, null),
        slotCount: 1,
        competencyCode: competency.code,
        competencyLabel: competency.label,
        coverageCompetencyId: competency.id,
        coverageCompetencyCode: competency.code,
        coverageCompetencyLabel: competency.label,
        colorToken: competency.colorToken,
        dates: postingDates,
        staffedPeople,
        requiredStaff: competency.requiredStaff,
        openShifts: postingDates.length,
        manualPostingId: null,
        claimedEmployeeId: null,
        claimedByName: null,
        claimedEmployeeIds: [],
        claimedByNames: [],
        swapEmployeeId: null,
        swapEmployeeName: null,
      });

      for (const candidate of candidateEntries) {
        const offeredCompetency = competencyMap[candidate.competencyId];

        if (!offeredCompetency) {
          continue;
        }

        nextPostings.push({
          id: `${schedule.id}:${candidate.competencyId}:${competency.id}:${postingDates[0]}:${slotIndex}:swap`,
          source: "auto",
          targetMode: "main",
          scheduleId: schedule.id,
          subScheduleId: null,
          scheduleName: schedule.name,
          shiftKind: segment.shiftKind,
          competencyId: candidate.competencyId,
          timeCodeId: null,
          assignmentKey: buildOvertimeAssignmentKey(candidate.competencyId, null),
          slotCount: 1,
          competencyCode: offeredCompetency.code,
          competencyLabel: offeredCompetency.label,
          coverageCompetencyId: competency.id,
          coverageCompetencyCode: competency.code,
          coverageCompetencyLabel: competency.label,
          colorToken: offeredCompetency.colorToken,
          dates: postingDates,
          staffedPeople,
          requiredStaff: competency.requiredStaff,
          openShifts: postingDates.length,
          manualPostingId: null,
          claimedEmployeeId: null,
          claimedByName: null,
          claimedEmployeeIds: [],
          claimedByNames: [],
          swapEmployeeId: candidate.employeeId,
          swapEmployeeName: candidate.employeeName,
        });
      }
    }
  }

  for (const manualPosting of snapshot.manualOvertimePostings) {
    const schedule = manualPosting.scheduleId ? scheduleMap[manualPosting.scheduleId] : null;
    const subSchedule = manualPosting.subScheduleId ? subScheduleMap[manualPosting.subScheduleId] : null;
    const competency = manualPosting.competencyId ? competencyMap[manualPosting.competencyId] : null;
    const timeCode = manualPosting.timeCodeId ? timeCodeMap[manualPosting.timeCodeId] : null;

    if ((!schedule && !subSchedule) || (!competency && !timeCode) || manualPosting.dates.length === 0) {
      continue;
    }

    const filledCells = manualPosting.dates.reduce((count, date) => count + countAssignments(manualPosting, date), 0);
    const claimedEmployeeIds = Array.from(claims.byManualPosting.get(manualPosting.id) ?? []);
    const claimedByNames = claimedEmployeeIds.map((employeeId) => employeeMap[employeeId]?.name ?? "Unknown worker");
    const claimedEmployeeId = claimedEmployeeIds[0] ?? null;
    const claimedEmployee = claimedEmployeeId ? employeeMap[claimedEmployeeId] : null;
    const remainingSlots = Math.max(0, manualPosting.slotCount - claimedEmployeeIds.length);

    nextPostings.push({
      id: `manual:${manualPosting.id}`,
      source: "manual",
      targetMode: subSchedule ? "sub" : "main",
      scheduleId: schedule?.id ?? null,
      subScheduleId: subSchedule?.id ?? null,
      scheduleName: schedule?.name ?? subSchedule?.name ?? "Unknown schedule",
      shiftKind: manualPosting.shiftKind,
      competencyId: competency?.id ?? null,
      timeCodeId: timeCode?.id ?? null,
      assignmentKey: buildOvertimeAssignmentKey(competency?.id ?? null, timeCode?.id ?? null),
      slotCount: manualPosting.slotCount,
      competencyCode: competency?.code ?? timeCode!.code,
      competencyLabel: competency?.label ?? timeCode!.label,
      coverageCompetencyId: competency?.id ?? null,
      coverageCompetencyCode: competency?.code ?? timeCode!.code,
      coverageCompetencyLabel: competency?.label ?? timeCode!.label,
      colorToken: competency?.colorToken ?? timeCode!.colorToken,
      dates: manualPosting.dates,
      staffedPeople: manualPosting.dates.length > 0 ? filledCells / manualPosting.dates.length : 0,
      requiredStaff: manualPosting.slotCount,
      openShifts: manualPosting.dates.length * remainingSlots,
      manualPostingId: manualPosting.id,
      claimedEmployeeId,
      claimedByName: claimedEmployee?.name ?? null,
      claimedEmployeeIds,
      claimedByNames,
      swapEmployeeId: null,
      swapEmployeeName: null,
    });
  }

  return nextPostings
    .map((posting) => sanitizePostingLabels(posting, competencyMap, timeCodeMap))
    .sort((left, right) =>
      Number(Boolean(right.claimedEmployeeId)) - Number(Boolean(left.claimedEmployeeId)) ||
      Number(right.source === "manual") - Number(left.source === "manual") ||
      Number(right.targetMode === "sub") - Number(left.targetMode === "sub") ||
      left.scheduleName.localeCompare(right.scheduleName) ||
      left.dates[0].localeCompare(right.dates[0]) ||
      left.shiftKind.localeCompare(right.shiftKind) ||
      left.competencyCode.localeCompare(right.competencyCode) ||
      (left.claimedByName ?? "").localeCompare(right.claimedByName ?? ""),
    );
}
