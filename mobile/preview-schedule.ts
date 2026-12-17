import { demoSchedulerSnapshot } from "../lib/demo-data";
import { offsetDate } from "../lib/mobile-calendar";
import { buildMobileSchedule } from "../lib/mobile-schedule";
import { getSuggestedCompetencyId, shiftForDate } from "../lib/scheduling";
import type { Employee, ShiftKind, TimeCode } from "../lib/types";

// Only the preview synthesizes assignments. A live schedule must come from
// stored and projected assignments, never from the rotation alone.
const crew = demoSchedulerSnapshot.schedules[0];
const viewer = crew.employees[0];
const off: TimeCode = {
  id: "off", code: "OFF", label: "Days off", colorToken: "slate",
  usageMode: "manual", workStatus: "off",
};

function previewAssignment(employee: Employee, date: string, shiftKind: ShiftKind) {
  return {
    date, employeeId: employee.id, scheduleId: crew.id, shiftKind,
    competencyId: shiftKind === "OFF" ? null : getSuggestedCompetencyId(employee, date) ?? employee.competencyIds[0],
    timeCodeId: shiftKind === "OFF" ? off.id : null,
  };
}

export function previewWeek(weekStart: string) {
  const assignments = Array.from({ length: 21 }, (_, i) => {
    const key = offsetDate(weekStart, i);
    return crew.employees.map(employee => previewAssignment(employee, key, shiftForDate(crew, key)));
  }).flat();
  return buildMobileSchedule(
    { ...demoSchedulerSnapshot, assignments, projectedAssignments: [], timeCodes: [off] },
    { displayName: viewer.firstName + " " + viewer.lastName, employeeId: viewer.id, scheduleId: crew.id, role: "worker" },
    weekStart,
  );
}
