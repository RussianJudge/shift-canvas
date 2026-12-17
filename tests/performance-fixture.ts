import type { AppRole, AppSession } from "../lib/types";

export const month = "2026-12";
export const today = "2026-12-17";
const scope = { company_id: "company", site_id: "site", business_area_id: "area" };
const roles: AppRole[] = ["worker", "leader", "admin"];

export function fixtureSession(role: AppRole = "worker"): AppSession {
  return {
    email: role + "@example.invalid", displayName: "Fixture", role,
    companyId: "company", siteId: "site", businessAreaId: "area",
    companyName: "Company", siteName: "Site", businessAreaName: "Area",
    scheduleId: "team0", scheduleName: "601", employeeId: "emp0",
    activeSiteId: "site", activeBusinessAreaId: "area",
  };
}

type Row = Record<string, string | number | boolean | null>;

export function makeFixtures(historyRows = 10500) {
  const schedules = Array.from({ length: 4 }, (_, i) => ({
    ...scope, id: "team" + i, name: String(601 + i), is_active: true,
    start_date: "2026-12-" + String(1 + 3 * i).padStart(2, "0"),
    day_shift_days: 3, night_shift_days: 3, off_days: 6,
  }));
  const competencies = Array.from({ length: 20 }, (_, i) => ({
    ...scope, id: "comp" + i, code: String(i + 1), label: "Post " + i, required_staff: 2,
  }));
  const employees = Array.from({ length: 160 }, (_, i) => ({
    ...scope, id: "emp" + i, first_name: "Fixture", last_name: String(i),
    schedule_id: schedules[Math.floor(i / 40)].id, role_title: "Operator", is_active: true,
  }));
  const rows: Record<string, Row[]> = {
    schedules, competencies,
    companies: [{ id: "company", name: "Company" }],
    sites: [{ ...scope, id: "site", name: "Site" }],
    business_areas: [{ ...scope, id: "area", name: "Area" }],
    profiles: roles.map(role => ({
      ...scope, id: role, role, email: fixtureSession(role).email, display_name: "Fixture",
      schedule_id: "team0", employee_id: "emp0",
    })),
    employees: [
      ...employees,
      { ...employees[0], id: "unassigned", schedule_id: null },
      { ...employees[0], id: "other-area", business_area_id: "other", schedule_id: null },
    ],
    employee_competencies: employees.map((e, i) => ({
      ...scope, employee_id: e.id, competency_id: competencies[i % 20].id,
    })),
    schedule_competencies: schedules.flatMap(s => competencies.map(c => ({
      ...scope, schedule_id: s.id, competency_id: c.id,
    }))),
    schedule_assignments: Array.from({ length: historyRows }, (_, i) => {
      // Finish on Dec 15 with 15 dates per worker in the visible month.
      const employee = employees[i % employees.length];
      const daysBack = Math.floor(i / employees.length);
      return {
        ...scope, employee_id: employee.id, schedule_id: employee.schedule_id,
        assignment_date: new Date(Date.UTC(2026, 11, 15 - daysBack)).toISOString().slice(0, 10),
        competency_id: competencies[i % 20].id, time_code_id: null, shift_kind: "DAY", notes: null,
      };
    }).reverse(),
    completed_sets: [{ ...scope, schedule_id: "team0", month_key: month, start_date: "2026-12-01", end_date: "2026-12-06" }],
    sub_schedules: [{ ...scope, id: "sub1", name: "Fixture sub", is_archived: false }],
    mutual_shift_postings: [{
      ...scope, id: "post", owner_employee_id: "emp0", owner_schedule_id: "team0",
      status: "open", month_key: month, created_at: today,
    }],
    mutual_shift_posting_dates: [{ ...scope, posting_id: "post", swap_date: "2026-12-31", shift_kind: "DAY" }],
    mutual_shift_applications: [{
      ...scope, id: "application", posting_id: "post", applicant_employee_id: "emp41",
      applicant_schedule_id: "team1", status: "open", created_at: today,
    }],
    mutual_shift_application_dates: [{ ...scope, application_id: "application", swap_date: "2027-01-01", shift_kind: "NIGHT" }],
  };
  return rows;
}

// Only the PostgREST read operators used by the baseline loaders. No network fallback.
export function fixtureRead(tables: ReturnType<typeof makeFixtures>, url: URL) {
  const table = url.pathname.split("/").at(-1)!;
  const params = url.searchParams;
  let rows = tables[table] ?? [];
  for (const [key, condition] of params) {
    if (["select", "order", "offset", "limit"].includes(key)) continue;
    const dot = condition.indexOf(".");
    const value = condition.slice(dot + 1);
    const values = new Set(value.slice(1, -1).split(","));
    rows = rows.filter(row => {
      const actual = String(row[key]);
      switch (condition.slice(0, dot)) {
        case "eq": return actual === value;
        case "neq": return actual !== value;
        case "gt": return actual > value;
        case "gte": return actual >= value;
        case "lte": return actual <= value;
        case "in": return values.has(actual);
        case "not": return value === "is.null" && row[key] != null;
        default: throw new Error("Unsupported fixture query");
      }
    });
  }
  const offset = Number(params.get("offset") ?? 0);
  const results = table === "sub_schedule_assignments" && params.get("select")?.includes("sub:sub_schedules!")
    ? rows.flatMap(row => {
        const sub = tables.sub_schedules.find(s => s.id === row.sub_schedule_id);
        return sub ? [{ ...row, sub }] : [];
      })
    : rows;
  const page = results.slice(offset, offset + Number(params.get("limit") ?? 1000));
  const range = page.length ? offset + "-" + (offset + page.length - 1) + "/*" : "*/*";
  return { table, page, range };
}
