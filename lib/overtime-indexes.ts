import type { OvertimeClaim, StoredAssignment, SubScheduleAssignment } from "@/lib/types";

type AssignmentTarget = {
  scheduleId: string | null;
  subScheduleId?: string | null;
  competencyId: string | null;
  timeCodeId?: string | null;
};

// Staffing counts describe the post actually worked, not the post a swap
// answers. The latter is resolved separately by buildOvertimeCoverageIndex.
export function buildOvertimeAssignmentCounts(
  assignments: StoredAssignment[],
  subAssignments: SubScheduleAssignment[] = [],
) {
  const counts = new Map<string, number>();
  function add(key: string) {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  function record(team: string, row: StoredAssignment | SubScheduleAssignment) {
    const prefix = `${team}:${row.date}`;
    if (row.competencyId) add(`${prefix}:comp:${row.competencyId}`);
    if (row.timeCodeId) add(`${prefix}:time:${row.timeCodeId}`);
  }
  for (const row of assignments) record(`main:${row.scheduleId}`, row);
  for (const row of subAssignments) record(`sub:${row.subScheduleId}`, row);

  return (target: AssignmentTarget, date: string) => {
    const team = target.scheduleId ? `main:${target.scheduleId}` : `sub:${target.subScheduleId}`;
    const post = target.competencyId ? `comp:${target.competencyId}` : `time:${target.timeCodeId}`;
    return counts.get(`${team}:${date}:${post}`) ?? 0;
  };
}

export function buildOvertimeClaimIndex(claims: OvertimeClaim[]) {
  const byManualPosting = new Map<string, Set<string>>();
  const byShift = new Map<string, Set<string>>();
  function add(index: Map<string, Set<string>>, key: string, employeeId: string) {
    const employees = index.get(key);
    if (employees) employees.add(employeeId);
    else index.set(key, new Set([employeeId]));
  }
  for (const claim of claims) {
    if (claim.manualPostingId) add(byManualPosting, claim.manualPostingId, claim.employeeId);
    if (claim.scheduleId && claim.competencyId) {
      add(byShift, `${claim.scheduleId}:${claim.competencyId}:${claim.date}`, claim.employeeId);
    }
  }

  function datesByEmployee(scheduleId: string, competencyId: string, dates: string[]) {
    const result = new Map<string, string[]>();
    for (const date of dates) {
      const employees = byShift.get(`${scheduleId}:${competencyId}:${date}`);
      if (!employees) continue;
      for (const employeeId of employees) {
        const shifts = result.get(employeeId);
        if (shifts) shifts.push(date);
        else result.set(employeeId, [date]);
      }
    }
    return result;
  }

  return { byManualPosting, datesByEmployee };
}
