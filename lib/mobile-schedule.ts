import { offsetDate, type MobileDay, type MobileSchedule } from "./mobile-calendar";
import { buildPersonalMonth } from "./personal-schedule";
import { shiftForDate } from "./scheduling";
import { parseTemporaryLoanAssignmentNote } from "./temporary-loans";
import type { AppSession, Schedule, SchedulerSnapshot, StoredAssignment } from "./types";

type Viewer = Pick<AppSession, "employeeId" | "scheduleId" | "role">;

export function resolveMobileCrew(schedules: Schedule[], viewer: Viewer) {
  const home = schedules.find(schedule => viewer.employeeId
    ? schedule.employees.some(employee => employee.id === viewer.employeeId)
    : schedule.id === viewer.scheduleId);
  return home ?? (viewer.role !== "worker" ? schedules.find(schedule => schedule.isActive) : undefined);
}

// Both the picker and the loader must use the same session-scoped choices.
export function resolveMobileTeams(schedules: Schedule[], viewer: Viewer, teamId?: string | null) {
  const home = resolveMobileCrew(schedules, viewer);
  const teams = home ? schedules.filter(team => team.isActive || team.id === home.id) : [];
  const selected = teamId == null ? home : teams.find(team => team.id === teamId);
  const hasPersonal = !!home?.employees.some(employee => employee.id === viewer.employeeId);
  return { home, teams, selected, hasPersonal };
}

export function buildMobileSchedule(
  snapshot: Pick<SchedulerSnapshot, "schedules" | "assignments" | "projectedAssignments" | "competencies" | "timeCodes">,
  viewer: Viewer & Pick<AppSession, "displayName">,
  weekStart: string,
  order: Record<string, string[]> = {},
  teamId?: string | null,
): MobileSchedule {
  const { schedules, competencies, timeCodes } = snapshot;
  const { home, teams, selected: crew, hasPersonal } = resolveMobileTeams(schedules, viewer, teamId);
  const result: MobileSchedule = {
    weekStart, displayName: viewer.displayName, teamName: crew?.name ?? null, personal: null, roster: [],
    teamId: crew?.id ?? null, homeTeamId: home?.id ?? null, hasPersonal,
    teams: teams.map(({ id, name }) => ({ id, name })),
  };
  if (!crew) return result;

  const personalView = crew === home && hasPersonal;
  const dates = Array.from({ length: personalView ? 21 : 7 }, (_, i) => ({
    date: offsetDate(weekStart, i), isWeekend: i % 7 >= 5,
  }));
  result.teamWeek = dates.slice(0, 7).map(day => shiftForDate(crew, day.date));
  const byEmployee = new Map<string, StoredAssignment[]>();
  // Preserve projection precedence without exposing the raw assignment or notes.
  for (const row of [...snapshot.assignments, ...snapshot.projectedAssignments]) {
    if (row.scheduleId !== crew.id || row.date < weekStart || row.date > dates[dates.length - 1].date) continue;
    const rows = byEmployee.get(row.employeeId) ?? [];
    rows.push(row);
    byEmployee.set(row.employeeId, rows);
  }
  const postNames = new Map(competencies.map(item => [item.code, item.label]));
  const teamNames = new Map(schedules.map(item => [item.id, item.name]));
  const rows = crew.employees.map(employee => ({ employee, borrowed: false }));
  for (const schedule of schedules) {
    if (schedule.id === crew.id) continue;
    for (const employee of schedule.employees) {
      if (byEmployee.get(employee.id)?.some(row => row.date <= dates[6].date)) {
        rows.push({ employee, borrowed: true });
      }
    }
  }
  const positions = new Map(order[crew.id]?.map((id, index) => [id, index]));
  rows.sort((a, b) => (positions.get(a.employee.id) ?? Infinity) - (positions.get(b.employee.id) ?? Infinity));

  for (const { employee, borrowed } of rows) {
    const mine = personalView && !borrowed && employee.id === viewer.employeeId;
    const days = buildPersonalMonth({
      employeeId: employee.id, scheduleId: crew.id, monthDays: mine ? dates : dates.slice(0, 7),
      assignments: byEmployee.get(employee.id) ?? [], projectedAssignments: [], competencies, timeCodes,
    }).map((day): MobileDay => {
      const { date, shiftKind, isWorking, colorToken, code } = day;
      const loan = parseTemporaryLoanAssignmentNote(day.notes);
      if (loan.role === "source") {
        const target = teamNames.get(loan.targetScheduleId ?? "");
        return { date, shiftKind, code: "LN", shiftLabel: "On loan", isWorking: true,
          colorToken: "blue", detail: target ? "Loaned to " + target : null, workTeam: target };
      }
      const mutual = day.notes?.startsWith("MUT|");
      const workTeam = day.subScheduleName ?? day.awayScheduleName;
      const detail = workTeam ?? (mutual ? "Mutual" : postNames.get(code));
      return {
        date, shiftKind, isWorking, colorToken, code: code || (mutual ? "MUT" : ""),
        workTeam: workTeam ?? undefined,
        shiftLabel: code ? day.shiftLabel : mutual ? "Mutual" : "No assignment",
        detail: detail ?? null,
      };
    });
    if (mine) result.personal = days;
    result.roster.push({
      name: [employee.firstName, employee.lastName].filter(Boolean).join(" ") || employee.name,
      role: employee.role, borrowed,
      week: days.slice(0, 7).map(({ code, colorToken }) => ({ code, colorToken })),
    });
  }
  return result;
}
