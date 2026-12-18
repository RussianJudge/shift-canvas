import type { SchedulerSnapshot, StoredAssignment } from "../lib/types";

export function metricsFixture(month = "2024-12"): SchedulerSnapshot {
  const date = (day: number) => month + "-" + String(day).padStart(2, "0");
  const competencies = ["a", "b", "c", "d"].map(id => ({
    id, code: id.toUpperCase(), label: "Post " + id, requiredStaff: 2, colorToken: "blue",
  }));
  const schedules = ["home", "away"].map((id, i) => ({
    id, name: String(i + 1), startDate: date(1 + 2 * i), isActive: true,
    dayShiftDays: 1, nightShiftDays: 1, offDays: 2, competencyIds: competencies.map(c => c.id),
    employees: (i ? ["Zed"] : ["Amy", "Bob", "Cam", "Dan"]).map((name, index) => ({
      id: name, name, firstName: name, lastName: "", role: "Operator", scheduleId: id, email: null,
      competencyIds: index ? ["a"] : ["b", "a"],
    })),
  }));
  const cell = (employeeId: string, day: number, scheduleId: string, competencyId: string | null,
    notes: string | null = null, timeCodeId: string | null = null): StoredAssignment =>
    ({ scheduleId, employeeId, date: date(day), competencyId, notes, timeCodeId, shiftKind: "DAY" });
  return {
    month, competencies, schedules, unassignedEmployees: [], productionUnits: [],
    manualOvertimePostings: [], completedSets: [], projectedAssignments: [],
    subSchedules: [], subScheduleAssignments: [], subScheduleMembers: [],
    timeCodes: ["off", "work"].map((id, i) => ({
      id, code: id, label: id, colorToken: "slate", usageMode: "manual", workStatus: i ? "working" : "off",
    })),
    assignments: [
      cell("Amy", 3, "away", "b"),
      cell("Amy", 4, "home", "a", "MUT|posting:mutual"),
      cell("Amy", 5, "home", null, null, "off"),
      cell("Amy", 7, "away", "a", "OT|claimant:Amy|claim:a|coverage:d|swap:Zed"),
      cell("Zed", 7, "away", "d", "OT|claimant:Amy|claim:a|coverage:d|swap:Zed|orig:a"),
      cell("Amy", 8, "away", "b"),
      cell("Bob", 8, "home", null, null, "work"),
      cell("Cam", 8, "home", "c"),
      cell("Dan", 11, "home", "d"),
      cell("Bob", 12, "home", "a"),
      cell("unknown", 12, "away", null, null, "off"),
    ],
    overtimeClaims: [
      { id: "one", scheduleId: "away", employeeId: "Amy", date: date(7), competencyId: "a" },
      { id: "two", scheduleId: "home", employeeId: "Cam", date: date(8), competencyId: "c" },
      { id: "three", scheduleId: null, subScheduleId: "sub", employeeId: "Zed", date: date(9), competencyId: "a" },
    ],
  };
}
