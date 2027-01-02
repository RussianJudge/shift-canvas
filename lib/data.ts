import "server-only";
import { cache } from "react";
import { offsetDate } from "@/lib/mobile-calendar";
import { resolveMobileTeams } from "@/lib/mobile-schedule";
import { ALL_SCHEDULES_PARAM } from "@/lib/schedule-context";
import { buildPersonalMonth } from "@/lib/personal-schedule";

import {
  formatEmployeeDisplayName,
  type EmployeeNameParts,
} from "@/lib/employee-names";
import { buildSubscriptionKey, type EmployeeContact } from "@/lib/notification-email";
import {
  resolveNotificationAddress,
  type NotificationEmailOverride,
} from "@/lib/notification-email-address";
import { buildAwayOvertimeAssignments, parseOvertimeAssignmentNote } from "@/lib/overtime";
import { parseMutualAssignmentNote } from "@/lib/mutuals";
import {
  buildAssignmentIndex,
  createAssignmentKey,
  getCompletedSetDatesForMonth,
  getEmployeeMap,
  getMonthDays,
  getSetAwareDateBounds,
  getWeeksForMonth,
  shiftMonthKey,
} from "@/lib/scheduling";
import {
  buildProjectedAssignmentIndex,
  buildProjectedSubScheduleAssignments,
  filterAssignmentsShadowedBySubSchedules,
} from "@/lib/sub-schedules";
import { getSupabaseAdminClient } from "@/lib/supabase";
import { measureLoader, startStage } from "@/lib/server-performance";
import type { MetricCell, MetricClaim, MetricsHistory } from "@/lib/metrics-summary";
import { shiftDateKey } from "@/lib/metrics";
import type {
  AppRole,
  AppSession,
  AppNotification,
  CompletedSet,
  Competency,
  Employee,
  EmployeeAccount,
  GridSchedule,
  ManualOvertimePosting,
  MutualShiftApplication,
  MutualShiftPosting,
  MutualSettings,
  MutualsSnapshot,
  OvertimeClaim,
  ProfileSnapshot,
  ProductionUnit,
  Schedule,
  SchedulePageSnapshot,
  SchedulerSnapshot,
  StoredAssignment,
  SubSchedule,
  SubScheduleAssignment,
  SubScheduleMember,
  TimeCode,
} from "@/lib/types";

/**
 * Server-only data loaders for the scheduling workspace.
 *
 * These helpers pull a month snapshot from Supabase and shape it into the
 * in-memory structure used by the rest of the app. The central goal is to keep
 * the UI mostly unaware of table layouts and row naming conventions.
 */
type DataClient = NonNullable<ReturnType<typeof getSupabaseAdminClient>>;
type SupabaseQueryError = { message: string; code?: string };
type PaginatedQuery<T> = {
  range: (
    from: number,
    to: number,
  ) => PromiseLike<{
    data: T[] | null;
    error: SupabaseQueryError | null;
  }>;
};

const SUPABASE_PAGE_SIZE = 1000;

type ScheduleRow = {
  id: string;
  name: string;
  start_date: string;
  day_shift_days: number;
  night_shift_days: number;
  off_days: number;
  is_active: boolean | null;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type ScheduleCompetencyRow = {
  schedule_id: string;
  competency_id: string;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type EmployeeRow = {
  id: string;
  schedule_id: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  role_title: string | null;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

const EMPLOYEE_SELECT_COLUMNS =
  "id, schedule_id, first_name, last_name, email, role_title, company_id, site_id, business_area_id";

type CompetencyRow = {
  id: string;
  code: string;
  label: string;
  color_token: string | null;
  required_staff: number | null;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type TimeCodeRow = {
  id: string;
  code: string;
  label: string;
  color_token: string | null;
  usage_mode: TimeCode["usageMode"] | null;
  work_status: TimeCode["workStatus"] | null;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type SubScheduleRow = {
  id: string;
  name: string;
  summary_time_code_id: string;
  is_archived: boolean;
  carry_workers_across_months: boolean;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type SubScheduleCompetencyRow = {
  sub_schedule_id: string;
  competency_id: string;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type SubScheduleMemberRow = {
  sub_schedule_id: string;
  employee_id: string;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type SubScheduleAssignmentRow = {
  id: string;
  sub_schedule_id: string;
  employee_id: string;
  assignment_date: string;
  competency_id: string | null;
  time_code_id: string | null;
  notes: string | null;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type EmployeeCompetencyRow = {
  employee_id: string;
  competency_id: string;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type AssignmentRow = {
  employee_id: string;
  schedule_id: string | null;
  assignment_date: string;
  competency_id: string | null;
  time_code_id: string | null;
  notes: string | null;
  shift_kind: StoredAssignment["shiftKind"];
  company_id?: string;
  site_id?: string;
  business_area_id?: string;
};

type ProductionUnitRow = {
  id: string;
  name: string;
  description: string | null;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type OvertimeClaimRow = {
  id: string;
  schedule_id: string | null;
  sub_schedule_id: string | null;
  employee_id: string;
  competency_id: string | null;
  time_code_id: string | null;
  assignment_date: string;
  manual_posting_id: string | null;
  company_id?: string;
  site_id?: string;
  business_area_id?: string;
};

type NotificationRow = {
  id: string;
  recipient_employee_id: string;
  type: string;
  title: string;
  body: string;
  href: string | null;
  read_at: string | null;
  created_at: string;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type ManualOvertimePostingRow = {
  id: string;
  schedule_id: string | null;
  sub_schedule_id: string | null;
  competency_id: string | null;
  time_code_id: string | null;
  slot_count: number | null;
  month_key: string;
  shift_kind: Exclude<StoredAssignment["shiftKind"], "OFF">;
  posting_dates: string[];
  created_at: string;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

/**
 * Reads every row from a Supabase query that may exceed PostgREST's page cap.
 *
 * Supabase commonly returns at most 1,000 rows for a single select. A fully
 * populated month of schedule cells can be larger than that, so assignment
 * loaders must page explicitly or late-month/late-roster cells can appear to
 * vanish after refresh even though the rows are saved in the database.
 */
export async function fetchAllRows<T>(query: PaginatedQuery<T>) {
  const rows: T[] = [];

  for (let from = 0; ; from += SUPABASE_PAGE_SIZE) {
    const to = from + SUPABASE_PAGE_SIZE - 1;
    const result = await query.range(from, to);

    if (result.error) {
      return {
        data: rows,
        error: result.error,
      };
    }

    const pageRows = result.data ?? [];
    rows.push(...pageRows);

    if (pageRows.length < SUPABASE_PAGE_SIZE) {
      return {
        data: rows,
        error: null,
      };
    }
  }
}

type CompletedSetRow = {
  schedule_id: string;
  month_key: string;
  start_date: string;
  end_date: string;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

// The roster is already scoped. Partition by employee (never home team, which
// would miss borrowed shifts). Limit concurrency and still page dense groups.
async function readOvertimeAssignments(ids: string[], query: (ids: string[]) => PaginatedQuery<AssignmentRow>) {
  // Roughly 18 worked days including set boundaries per worker per month.
  const batchSize = Math.floor(SUPABASE_PAGE_SIZE / 18);
  const concurrency = 3;
  const rows: AssignmentRow[] = [];
  for (let offset = 0; offset < ids.length; offset += concurrency * batchSize) {
    const reads = [];
    for (let i = offset; i < ids.length && i < offset + concurrency * batchSize; i += batchSize) {
      reads.push(fetchAllRows(query(ids.slice(i, i + batchSize))));
    }
    for (const result of await Promise.all(reads)) {
      if (result.error) throw new Error("Could not load overtime assignments.");
      rows.push(...result.data);
    }
  }
  return { data: rows, error: null };
}

type ProfileRow = {
  id: string;
  company_id?: string;
  site_id?: string;
  business_area_id?: string;
};

type UserSchedulePinRow = {
  schedule_id: string;
  employee_id: string;
  sort_order: number;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type ScheduleEmployeeOrderRow = {
  schedule_id: string;
  employee_id: string;
  sort_order: number;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type MutualShiftPostingRow = {
  id: string;
  owner_employee_id: string;
  owner_schedule_id: string;
  status: MutualShiftPosting["status"];
  month_key: string;
  accepted_application_id: string | null;
  owner_leader_approved_at: string | null;
  owner_leader_approved_by_name: string | null;
  applicant_leader_approved_at: string | null;
  applicant_leader_approved_by_name: string | null;
  created_at: string;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type MutualShiftPostingDateRow = {
  posting_id: string;
  swap_date: string;
  shift_kind: Exclude<StoredAssignment["shiftKind"], "OFF">;
};

type MutualShiftApplicationRow = {
  id: string;
  posting_id: string;
  applicant_employee_id: string;
  applicant_schedule_id: string;
  status: MutualShiftApplication["status"];
  created_at: string;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type MutualShiftApplicationDateRow = {
  application_id: string;
  swap_date: string;
  shift_kind: Exclude<StoredAssignment["shiftKind"], "OFF">;
};

/**
 * Returns the only Supabase client that can reliably read this app's data.
 *
 * The app does not yet attach a real Supabase Auth user session to server-side
 * reads. That means an anon client is not an acceptable fallback here, because
 * RLS policies on the core tables allow `authenticated` reads, not anonymous
 * reads. Falling back to anon would make the app look like it has "no data"
 * when the real problem is "the runtime has no privileged database client."
 */
function getDataClient() {
  return getSupabaseAdminClient();
}

/**
 * Applies the current user's organization boundary to a Supabase query.
 *
 * Admins can see the whole company. Leaders and workers are narrowed to a
 * single business area inside that company/site hierarchy.
 */
export function applySessionScope(query: any, session?: AppSession | null, prefix = "") {
  if (!session?.companyId) {
    return query;
  }

  const companyScoped = query.eq(prefix + "company_id", session.companyId);

  if (session.role === "admin") {
    if (session.activeSiteId && session.activeBusinessAreaId) {
      return companyScoped
        .eq(prefix + "site_id", session.activeSiteId)
        .eq(prefix + "business_area_id", session.activeBusinessAreaId);
    }

    if (session.activeSiteId) {
      return companyScoped.eq(prefix + "site_id", session.activeSiteId);
    }

    return companyScoped;
  }

  return companyScoped
    .eq(prefix + "site_id", session.siteId)
    .eq(prefix + "business_area_id", session.businessAreaId);
}

/**
 * The exact set of fields `applySessionScope` reads. Used as a cache key so
 * cached reference data is partitioned strictly by organization scope and can
 * never leak across companies/sites/business areas.
 */
type ScopeCacheKey = {
  companyId: string | null;
  role: string | null;
  activeSiteId: string | null;
  activeBusinessAreaId: string | null;
  siteId: string | null;
  businessAreaId: string | null;
};

function toScopeCacheKey(session?: AppSession | null): ScopeCacheKey {
  return {
    companyId: session?.companyId ?? null,
    role: session?.role ?? null,
    activeSiteId: session?.activeSiteId ?? null,
    activeBusinessAreaId: session?.activeBusinessAreaId ?? null,
    siteId: session?.siteId ?? null,
    businessAreaId: session?.businessAreaId ?? null,
  };
}

/** Minimal session containing only the fields `applySessionScope` consumes. */
function sessionFromScopeCacheKey(scope: ScopeCacheKey): AppSession {
  return {
    companyId: scope.companyId ?? undefined,
    role: scope.role ?? "worker",
    activeSiteId: scope.activeSiteId ?? undefined,
    activeBusinessAreaId: scope.activeBusinessAreaId ?? undefined,
    siteId: scope.siteId ?? undefined,
    businessAreaId: scope.businessAreaId ?? undefined,
  } as AppSession;
}

export async function getAdminScopeOptions(session: AppSession) {
  const supabase = getDataClient();

  if (!supabase || session.role !== "admin") {
    return {
      sites: [] as Array<{ id: string; name: string }>,
      businessAreas: [] as Array<{ id: string; siteId: string; name: string }>,
    };
  }

  // Both in one wave. Business areas carry no company of their own, so they are
  // filtered through their site rather than by waiting for the site ids.
  const [sitesResult, businessAreasResult] = await Promise.all([
    supabase.from("sites").select("id, name").eq("company_id", session.companyId).order("name"),
    supabase
      .from("business_areas")
      .select("id, site_id, name, sites!site_id!inner(company_id)")
      .eq("sites.company_id", session.companyId)
      .order("name"),
  ]);

  const sites = ((sitesResult.data as Array<{ id: string; name: string }> | null) ?? []);

  return {
    sites,
    businessAreas: ((businessAreasResult.data as Array<{ id: string; site_id: string; name: string }> | null) ?? []).map(
      (row) => ({
        id: row.id,
        siteId: row.site_id,
        name: row.name,
      }),
    ),
  };
}

/** Empty snapshot shape used when data is unavailable or a page is unconfigured. */
function emptySnapshot(month: string, overrides: Partial<SchedulerSnapshot> = {}): SchedulerSnapshot {
  return {
    month,
    productionUnits: [],
    unassignedEmployees: [],
    competencies: [],
    timeCodes: [],
    schedules: [],
    assignments: [],
    projectedAssignments: [],
    overtimeClaims: [],
    manualOvertimePostings: [],
    completedSets: [],
    subSchedules: [],
    subScheduleAssignments: [],
    subScheduleMembers: [],
    ...overrides,
  };
}

/**
 * Logs query failures in a consistent way across the different snapshot
 * loaders.
 *
 * This matters because several pages intentionally degrade to an "empty"
 * snapshot instead of throwing. Without explicit logs, a real database/query
 * failure can look identical to "there is simply no data in this scope."
 */
function logSnapshotQueryErrors(
  context: string,
  errors: Array<[string, { message?: string } | null | undefined]>,
) {
  const failingQueries = errors.filter((entry) => entry[1]);

  if (failingQueries.length === 0) {
    return;
  }

  console.error(
    `${context} loaded with query errors:`,
    failingQueries.map(([name, error]) => `${name}: ${error?.message ?? "unknown error"}`),
  );
}

/**
 * Logs when a scoped loader returns nothing at all.
 *
 * This is especially useful after the company/site/business-area rollout,
 * because "empty because the business area truly has no data" and "empty
 * because the scope/session is wrong" look identical in the UI.
 */
function logScopedEmptyState(
  context: string,
  counts: Record<string, number>,
  session?: AppSession | null,
) {
  const totalRows = Object.values(counts).reduce((sum, count) => sum + count, 0);

  if (totalRows > 0) {
    return;
  }

  console.error(`${context} returned an empty scoped dataset`, {
    role: session?.role ?? null,
    companyId: session?.companyId ?? null,
    siteId: session?.siteId ?? null,
    businessAreaId: session?.businessAreaId ?? null,
    activeSiteId: session?.activeSiteId ?? null,
    activeBusinessAreaId: session?.activeBusinessAreaId ?? null,
    counts,
  });
}

function getMonthBounds(month: string) {
  const [year, monthIndex] = month.split("-").map(Number);
  return {
    monthStart: `${month}-01`,
    monthEnd: new Date(Date.UTC(year, monthIndex, 0)).toISOString().slice(0, 10),
  };
}

function getYearBounds(month: string) {
  const year = month.slice(0, 4);

  return {
    yearStart: `${year}-01-01`,
    yearEnd: `${year}-12-31`,
  };
}

/** Expands a month into the previous/current/next query window for cross-month sets. */
function getExtendedMonthBounds(month: string) {
  const previousMonth = shiftMonthKey(month, -1);
  const nextMonth = shiftMonthKey(month, 1);
  const { monthStart } = getMonthBounds(previousMonth);
  const { monthEnd } = getMonthBounds(nextMonth);

  return {
    monthStart,
    monthEnd,
    windowMonths: [previousMonth, month, nextMonth],
  };
}

type ScheduleSelection = {
  requestedId: string | null;
  homeId: string | null;
  employeeId: string | null;
};

function resolvePreferredScheduleId(schedules: Schedule[], selection: ScheduleSelection) {
  const { requestedId, homeId, employeeId } = selection;
  if (requestedId && schedules.some((schedule) => schedule.id === requestedId)) {
    return requestedId;
  }

  if (homeId && schedules.some((schedule) => schedule.id === homeId)) {
    return homeId;
  }

  const linked = employeeId
    ? schedules.find((schedule) => schedule.employees.some((employee) => employee.id === employeeId))
    : undefined;
  return linked?.id ?? schedules[0]?.id ?? null;
}

function mapProductionUnits(rows: ProductionUnitRow[]) {
  return rows.map<ProductionUnit>((row) => ({
    id: row.id,
    name: row.name,
    description: row.description ?? "",
    companyId: row.company_id,
    siteId: row.site_id,
    businessAreaId: row.business_area_id,
  }));
}

/** Maps competency rows and enforces safe defaults for UI rendering. */
function mapCompetencies(rows: CompetencyRow[]) {
  return rows.map<Competency>((row) => ({
    id: row.id,
    code: row.code,
    label: row.label,
    colorToken: row.color_token ?? "slate",
    requiredStaff: Math.max(1, row.required_staff ?? 1),
    companyId: row.company_id,
    siteId: row.site_id,
    businessAreaId: row.business_area_id,
  }));
}

function mapTimeCodes(rows: TimeCodeRow[]) {
  return rows.map<TimeCode>((row) => ({
    id: row.id,
    code: row.code,
    label: row.label,
    colorToken: row.color_token ?? "slate",
    usageMode: row.usage_mode ?? "manual",
    workStatus: row.work_status ?? "working",
    companyId: row.company_id,
    siteId: row.site_id,
    businessAreaId: row.business_area_id,
  }));
}

function mapSubSchedules(rows: SubScheduleRow[], subScheduleCompetencyRows: Pick<SubScheduleCompetencyRow, "sub_schedule_id" | "competency_id">[]) {
  const competencyIdsBySubSchedule = subScheduleCompetencyRows.reduce<Record<string, string[]>>((map, row) => {
    map[row.sub_schedule_id] ??= [];
    map[row.sub_schedule_id].push(row.competency_id);
    return map;
  }, {});

  return rows.map<SubSchedule>((row) => ({
    id: row.id,
    name: row.name,
    summaryTimeCodeId: row.summary_time_code_id,
    isArchived: row.is_archived,
    competencyIds: competencyIdsBySubSchedule[row.id] ?? [],
    carryWorkersAcrossMonths: row.carry_workers_across_months,
    companyId: row.company_id,
    siteId: row.site_id,
    businessAreaId: row.business_area_id,
  }));
}

function mapSubScheduleAssignments(rows: SubScheduleAssignmentRow[]) {
  return rows.map<SubScheduleAssignment>((row) => ({
    id: row.id,
    subScheduleId: row.sub_schedule_id,
    employeeId: row.employee_id,
    date: row.assignment_date,
    competencyId: row.competency_id,
    timeCodeId: row.time_code_id,
    notes: row.notes,
    companyId: row.company_id,
    siteId: row.site_id,
    businessAreaId: row.business_area_id,
  }));
}

function mapSubScheduleMembers(rows: SubScheduleMemberRow[]) {
  return rows.map<SubScheduleMember>((row) => ({
    subScheduleId: row.sub_schedule_id,
    employeeId: row.employee_id,
    companyId: row.company_id,
    siteId: row.site_id,
    businessAreaId: row.business_area_id,
  }));
}

/** Joins employees with their competency links and groups them by shift/schedule. */
function buildEmployeesBySchedule(
  employeeRows: EmployeeRow[],
  employeeCompetencyRows: Pick<EmployeeCompetencyRow, "employee_id" | "competency_id">[],
) {
  const competenciesByEmployee = employeeCompetencyRows.reduce<Record<string, string[]>>((map, row) => {
    map[row.employee_id] ??= [];
    map[row.employee_id].push(row.competency_id);
    return map;
  }, {});

  return employeeRows.reduce<Record<string, Employee[]>>((map, row) => {
    if (!row.schedule_id) {
      return map;
    }

    const nameParts: EmployeeNameParts = {
      firstName: row.first_name ?? "",
      lastName: row.last_name ?? "",
    };

    map[row.schedule_id] ??= [];
    map[row.schedule_id].push({
      id: row.id,
      firstName: nameParts.firstName,
      lastName: nameParts.lastName,
      email: row.email,
      name: formatEmployeeDisplayName(nameParts),
      role: row.role_title ?? "Operator",
      scheduleId: row.schedule_id,
      competencyIds: competenciesByEmployee[row.id] ?? [],
      companyId: row.company_id,
      siteId: row.site_id,
      businessAreaId: row.business_area_id,
    });
    return map;
  }, {});
}

function mapUnassignedEmployees(
  employeeRows: EmployeeRow[],
  employeeCompetencyRows: EmployeeCompetencyRow[],
) {
  const competenciesByEmployee = employeeCompetencyRows.reduce<Record<string, string[]>>((map, row) => {
    map[row.employee_id] ??= [];
    map[row.employee_id].push(row.competency_id);
    return map;
  }, {});

  return employeeRows
    .filter((row) => !row.schedule_id)
    .map<Employee>((row) => {
      const nameParts: EmployeeNameParts = {
        firstName: row.first_name ?? "",
        lastName: row.last_name ?? "",
      };

      return {
        id: row.id,
        firstName: nameParts.firstName,
        lastName: nameParts.lastName,
        email: row.email,
        name: formatEmployeeDisplayName(nameParts),
        role: row.role_title ?? "Operator",
        scheduleId: "",
        competencyIds: competenciesByEmployee[row.id] ?? [],
        companyId: row.company_id,
        siteId: row.site_id,
        businessAreaId: row.business_area_id,
      };
    });
}

function mapSchedules(
  scheduleRows: ScheduleRow[],
  employeesBySchedule: Record<string, Employee[]>,
  scheduleCompetencyRows: Pick<ScheduleCompetencyRow, "schedule_id" | "competency_id">[],
) {
  const competencyIdsBySchedule = scheduleCompetencyRows.reduce<Record<string, string[]>>((map, row) => {
    map[row.schedule_id] ??= [];
    map[row.schedule_id].push(row.competency_id);
    return map;
  }, {});

  return scheduleRows.map<Schedule>((row) => ({
    id: row.id,
    name: row.name,
    startDate: row.start_date,
    dayShiftDays: row.day_shift_days,
    nightShiftDays: row.night_shift_days,
    offDays: row.off_days,
    isActive: row.is_active ?? true,
    employees: employeesBySchedule[row.id] ?? [],
    competencyIds: competencyIdsBySchedule[row.id] ?? [],
    companyId: row.company_id,
    siteId: row.site_id,
    businessAreaId: row.business_area_id,
  }));
}

function mapAssignments(rows: AssignmentRow[], forOvertime = false) {
  return rows.map<StoredAssignment>((row) => {
    const cell: StoredAssignment = {
      employeeId: row.employee_id,
      scheduleId: row.schedule_id ?? "",
      date: row.assignment_date,
      competencyId: row.competency_id,
      timeCodeId: row.time_code_id,
      shiftKind: row.shift_kind,
    };
    // The board needs swap/coverage metadata and mutual protection, not
    // personal notes or organization keys for every cell.
    if (forOvertime) {
      if (row.notes?.startsWith("OT|") || row.notes?.startsWith("MUT|")) cell.notes = row.notes;
    } else {
      cell.notes = row.notes;
      cell.companyId = row.company_id;
      cell.siteId = row.site_id;
      cell.businessAreaId = row.business_area_id;
    }
    return cell;
  });
}

function mapOvertimeClaims(rows: OvertimeClaimRow[]) {
  return rows.map<OvertimeClaim>((row) => ({
    id: row.id,
    scheduleId: row.schedule_id,
    subScheduleId: row.sub_schedule_id,
    employeeId: row.employee_id,
    competencyId: row.competency_id,
    timeCodeId: row.time_code_id,
    date: row.assignment_date,
    manualPostingId: row.manual_posting_id,
    companyId: row.company_id,
    siteId: row.site_id,
    businessAreaId: row.business_area_id,
  }));
}

function mapNotifications(rows: NotificationRow[]) {
  return rows.map<AppNotification>((row) => ({
    id: row.id,
    recipientEmployeeId: row.recipient_employee_id,
    type: row.type,
    title: row.title,
    body: row.body,
    href: row.href,
    readAt: row.read_at,
    createdAt: row.created_at,
    companyId: row.company_id,
    siteId: row.site_id,
    businessAreaId: row.business_area_id,
  }));
}

function mapManualOvertimePostings(rows: ManualOvertimePostingRow[]) {
  return rows.map<ManualOvertimePosting>((row) => ({
    id: row.id,
    scheduleId: row.schedule_id,
    subScheduleId: row.sub_schedule_id,
    competencyId: row.competency_id,
    timeCodeId: row.time_code_id,
    slotCount: Math.max(1, row.slot_count ?? 1),
    month: row.month_key,
    shiftKind: row.shift_kind,
    dates: [...row.posting_dates].sort(),
    createdAt: row.created_at,
    companyId: row.company_id,
    siteId: row.site_id,
    businessAreaId: row.business_area_id,
  }));
}

function mapCompletedSets(rows: CompletedSetRow[]) {
  return rows.map<CompletedSet>((row) => ({
    scheduleId: row.schedule_id,
    month: row.month_key,
    startDate: row.start_date,
    endDate: row.end_date,
    companyId: row.company_id,
    siteId: row.site_id,
    businessAreaId: row.business_area_id,
  }));
}

/**
 * Loads only scoped schedules plus active employees, with optional competency
 * links for pages that need qualification lookups.
 *
 * Several routes need roster context but do not need schedule cells, overtime,
 * or completed-set state. Centralizing this narrower loader avoids making those
 * pages pay the full scheduler snapshot cost.
 */
async function runScopedSchedulesWithEmployees(
  scope: ScopeCacheKey,
  includeEmployeeCompetencies: boolean,
) {
  const supabase = getDataClient();

  if (!supabase) {
    return null;
  }

  const session = sessionFromScopeCacheKey(scope);
  const endRoster = startStage("roster");
  const [schedulesResult, employeesResult, employeeCompetenciesResult, scheduleCompetenciesResult] = await Promise.all([
    applySessionScope(
      supabase.from("schedules").select("id, name, start_date, day_shift_days, night_shift_days, off_days, is_active, company_id, site_id, business_area_id"),
      session,
    ).order("name"),
    applySessionScope(
      supabase
        .from("employees")
        .select(EMPLOYEE_SELECT_COLUMNS),
      session,
    )
      .eq("is_active", true)
      .order("last_name")
      .order("first_name"),
    includeEmployeeCompetencies
      ? applySessionScope(
          supabase.from("employee_competencies").select("employee_id, competency_id, company_id, site_id, business_area_id"),
        session,
      )
      : Promise.resolve({ data: [], error: null }),
    applySessionScope(
      supabase.from("schedule_competencies").select("schedule_id, competency_id, company_id, site_id, business_area_id"),
      session,
    ),
  ]);

  const employeeRows = (employeesResult.data as EmployeeRow[] | null) ?? [];
  const employeeCompetencyRows = (employeeCompetenciesResult.data as EmployeeCompetencyRow[] | null) ?? [];
  const scheduleCompetencyRows = (scheduleCompetenciesResult.data as ScheduleCompetencyRow[] | null) ?? [];
  const employeesBySchedule = buildEmployeesBySchedule(employeeRows, employeeCompetencyRows);
  endRoster?.();

  return {
    schedules: mapSchedules((schedulesResult.data as ScheduleRow[] | null) ?? [], employeesBySchedule, scheduleCompetencyRows),
    unassignedEmployees: mapUnassignedEmployees(employeeRows, employeeCompetencyRows),
    employeeRows,
    employeeCompetencyRows,
    errors: [
      ["schedules", schedulesResult.error],
      ["employees", employeesResult.error],
      ["employee_competencies", employeeCompetenciesResult.error],
      ["schedule_competencies", scheduleCompetenciesResult.error],
    ] as Array<[string, { message?: string } | null | undefined]>,
  };
}

async function getScopedSchedulesWithEmployees(
  session?: AppSession | null,
  options: {
    includeEmployeeCompetencies?: boolean;
  } = {},
) {
  const { includeEmployeeCompetencies = false } = options;
  return runScopedSchedulesWithEmployees(toScopeCacheKey(session), includeEmployeeCompetencies);
}

/** Normalizes a full date into the `YYYY-MM` month key used in routing. */
function getMonthKeyFromDate(isoDate: string) {
  return isoDate.slice(0, 7);
}

/**
 * Loads the full scheduler snapshot for a month.
 *
 * The schedule screen and several downstream pages rely on one consistent shape
 * that includes:
 * - reference data (competencies/time codes/units)
 * - schedules with employees attached
 * - assignments for the extended month window
 * - overtime claims
 * - completed-set state
 */
export async function getSchedulerSnapshot(month: string, session?: AppSession | null) {
  const supabase = getDataClient();

  if (!supabase) {
    console.error("Scheduler snapshot unavailable: SUPABASE_SERVICE_ROLE_KEY is missing or invalid.");
    return emptySnapshot(month);
  }

  const { monthStart, monthEnd, windowMonths } = getExtendedMonthBounds(month);

  const [
    unitsResult,
    competenciesResult,
    timeCodesResult,
    subSchedulesResult,
    subScheduleCompetenciesResult,
    schedulesResult,
    scheduleCompetenciesResult,
    employeesResult,
    employeeCompetenciesResult,
    overtimeClaimsResult,
    manualOvertimePostingsResult,
    completedSetsResult,
  ] = await Promise.all([
    applySessionScope(
      supabase.from("production_units").select("id, name, description, company_id, site_id, business_area_id"),
      session,
    ).order("name"),
    applySessionScope(
      supabase.from("competencies").select("id, code, label, color_token, required_staff, company_id, site_id, business_area_id"),
      session,
    ).order("code"),
    applySessionScope(
      supabase.from("time_codes").select("id, code, label, color_token, usage_mode, work_status, company_id, site_id, business_area_id"),
      session,
    ).order("code"),
    applySessionScope(
      supabase
        .from("sub_schedules")
        .select("id, name, summary_time_code_id, is_archived, company_id, site_id, business_area_id"),
      session,
    )
      .order("is_archived")
      .order("name"),
    applySessionScope(
      supabase
        .from("sub_schedule_competencies")
        .select("sub_schedule_id, competency_id, company_id, site_id, business_area_id"),
      session,
    ),
    applySessionScope(
      supabase.from("schedules").select("id, name, start_date, day_shift_days, night_shift_days, off_days, is_active, company_id, site_id, business_area_id"),
      session,
    ).order("name"),
    applySessionScope(
      supabase.from("schedule_competencies").select("schedule_id, competency_id, company_id, site_id, business_area_id"),
      session,
    ),
    applySessionScope(
      supabase
      .from("employees")
      .select(EMPLOYEE_SELECT_COLUMNS),
        session,
      )
      .eq("is_active", true)
      .order("last_name")
      .order("first_name"),
    applySessionScope(
      supabase.from("employee_competencies").select("employee_id, competency_id, company_id, site_id, business_area_id"),
      session,
    ),
    fetchAllRows<OvertimeClaimRow>(
      applySessionScope(
        supabase
        .from("overtime_claims")
        .select("id, schedule_id, sub_schedule_id, employee_id, competency_id, time_code_id, assignment_date, manual_posting_id"),
        session,
      )
        .gte("assignment_date", monthStart)
        .lte("assignment_date", monthEnd)
        .order("assignment_date")
        .order("id"),
    ),
    applySessionScope(
      supabase
      .from("manual_overtime_postings")
      .select("id, schedule_id, sub_schedule_id, competency_id, time_code_id, slot_count, month_key, shift_kind, posting_dates, created_at, company_id, site_id, business_area_id"),
      session,
    )
      .eq("month_key", month),
    applySessionScope(
      supabase
      .from("completed_sets")
      .select("schedule_id, month_key, start_date, end_date, company_id, site_id, business_area_id"),
      session,
    )
      .in("month_key", windowMonths),
  ]);

  if (schedulesResult.error) {
    console.error("Scheduler snapshot failed to load schedules:", schedulesResult.error.message);
    return emptySnapshot(month);
  }

  const employeeRows = (employeesResult.data as EmployeeRow[] | null) ?? [];
  const visibleEmployeeIds = employeeRows.map((employee) => employee.id);
  /**
   * Assignment rows are intentionally loaded through the already-scoped
   * employee ids instead of `applySessionScope(schedule_assignments, session)`.
   *
   * Why this matters: the app gained company/site/business-area columns after
   * schedules were already in use. Older or manually repaired assignment rows
   * can have valid `employee_id` + `assignment_date` data but stale scope
   * columns. If we filter those rows by their own scope, Supabase contains the
   * squares but the schedule grid cannot see them. The employee query above is
   * still authority-scoped, so this remains permission-safe while making the
   * renderer resilient to legacy assignment metadata.
   */
  const assignmentsResult =
    visibleEmployeeIds.length > 0
      ? await fetchAllRows<AssignmentRow>(
          supabase
            .from("schedule_assignments")
            .select("employee_id, schedule_id, assignment_date, competency_id, time_code_id, notes, shift_kind")
            .in("employee_id", visibleEmployeeIds)
            .gte("assignment_date", monthStart)
            .lte("assignment_date", monthEnd)
            .order("assignment_date")
            .order("employee_id")
            .order("schedule_id", { nullsFirst: false }),
        )
      : { data: [], error: null };
  const assignmentRows = (assignmentsResult.data as AssignmentRow[] | null) ?? [];
  const subScheduleAssignmentsResult = await fetchAllRows<SubScheduleAssignmentRow>(
    applySessionScope(
      supabase
        .from("sub_schedule_assignments")
        .select("id, sub_schedule_id, employee_id, assignment_date, competency_id, time_code_id, notes, company_id, site_id, business_area_id"),
      session,
    )
      .gte("assignment_date", monthStart)
      .lte("assignment_date", monthEnd)
      .order("assignment_date")
      .order("employee_id")
      .order("sub_schedule_id"),
  );
  const subScheduleAssignmentRows = (subScheduleAssignmentsResult.data as SubScheduleAssignmentRow[] | null) ?? [];
  const scopedCompetencyRows = (competenciesResult.data as CompetencyRow[] | null) ?? [];
  const scopedTimeCodeRows = (timeCodesResult.data as TimeCodeRow[] | null) ?? [];
  const subScheduleRows = (subSchedulesResult.data as SubScheduleRow[] | null) ?? [];
  const subScheduleCompetencyRows =
    (subScheduleCompetenciesResult.data as SubScheduleCompetencyRow[] | null) ?? [];
  const mappedSubScheduleAssignments = mapSubScheduleAssignments(subScheduleAssignmentRows);
  const filteredAssignmentRows = filterAssignmentsShadowedBySubSchedules(
    assignmentRows.map((row) => ({
      employeeId: row.employee_id,
      date: row.assignment_date,
      row,
    })),
    mappedSubScheduleAssignments,
  ).map((entry) => entry.row);
  const loadedCompetencyIds = new Set(scopedCompetencyRows.map((competency) => competency.id));
  const loadedTimeCodeIds = new Set(scopedTimeCodeRows.map((timeCode) => timeCode.id));
  const missingReferencedCompetencyIds = [
    ...new Set(
      [
        ...filteredAssignmentRows
          .map((assignment) => assignment.competency_id)
          .filter((competencyId): competencyId is string => Boolean(competencyId)),
        ...subScheduleAssignmentRows
          .map((assignment) => assignment.competency_id)
          .filter((competencyId): competencyId is string => Boolean(competencyId)),
      ],
    ),
  ].filter((competencyId) => !loadedCompetencyIds.has(competencyId));
  const missingReferencedTimeCodeIds = [
    ...new Set(
      [
        ...filteredAssignmentRows
          .map((assignment) => assignment.time_code_id)
          .filter((timeCodeId): timeCodeId is string => Boolean(timeCodeId)),
        ...subScheduleRows
          .map((subSchedule) => subSchedule.summary_time_code_id)
          .filter((timeCodeId): timeCodeId is string => Boolean(timeCodeId)),
        ...subScheduleAssignmentRows
          .map((assignment) => assignment.time_code_id)
          .filter((timeCodeId): timeCodeId is string => Boolean(timeCodeId)),
        ...(((manualOvertimePostingsResult.data as ManualOvertimePostingRow[] | null) ?? [])
          .map((posting) => posting.time_code_id)
          .filter((timeCodeId): timeCodeId is string => Boolean(timeCodeId))),
        ...(((overtimeClaimsResult.data as OvertimeClaimRow[] | null) ?? [])
          .map((claim) => claim.time_code_id)
          .filter((timeCodeId): timeCodeId is string => Boolean(timeCodeId))),
      ],
    ),
  ].filter((timeCodeId) => !loadedTimeCodeIds.has(timeCodeId));
  /**
   * If a visible assignment references a code whose scope columns are stale, the
   * assignment row loads but the cell still appears blank because the renderer
   * cannot resolve the code label/color. Pull the exact referenced codes back
   * into the snapshot, constrained to the same company, so legacy cell rows can
   * render while we repair their metadata.
   */
  const referencedCompetenciesResult =
    missingReferencedCompetencyIds.length > 0
      ? await supabase
          .from("competencies")
          .select("id, code, label, color_token, required_staff, company_id, site_id, business_area_id")
          .in("id", missingReferencedCompetencyIds)
          .eq("company_id", session?.companyId ?? "")
      : { data: [], error: null };
  const referencedTimeCodesResult =
    missingReferencedTimeCodeIds.length > 0
      ? await supabase
          .from("time_codes")
          .select("id, code, label, color_token, usage_mode, work_status, company_id, site_id, business_area_id")
          .in("id", missingReferencedTimeCodeIds)
          .eq("company_id", session?.companyId ?? "")
      : { data: [], error: null };
  const competencyRowsById = new Map(
    [
      ...scopedCompetencyRows,
      ...((referencedCompetenciesResult.data as CompetencyRow[] | null) ?? []),
    ].map((competency) => [competency.id, competency]),
  );
  const timeCodeRowsById = new Map(
    [
      ...scopedTimeCodeRows,
      ...((referencedTimeCodesResult.data as TimeCodeRow[] | null) ?? []),
    ].map((timeCode) => [timeCode.id, timeCode]),
  );

  const queryErrors = [
    ["production_units", unitsResult.error],
    ["competencies", competenciesResult.error],
    ["time_codes", timeCodesResult.error],
    ["sub_schedules", subSchedulesResult.error],
    ["sub_schedule_competencies", subScheduleCompetenciesResult.error],
    ["schedule_competencies", scheduleCompetenciesResult.error],
    ["employees", employeesResult.error],
    ["employee_competencies", employeeCompetenciesResult.error],
    ["schedule_assignments", assignmentsResult.error],
    ["sub_schedule_assignments", subScheduleAssignmentsResult.error],
    ["referenced_competencies", referencedCompetenciesResult.error],
    ["referenced_time_codes", referencedTimeCodesResult.error],
    ["overtime_claims", overtimeClaimsResult.error],
    ["manual_overtime_postings", manualOvertimePostingsResult.error],
    ["completed_sets", completedSetsResult.error],
  ].filter((entry) => entry[1]);

  if (queryErrors.length > 0) {
    console.error(
      "Scheduler snapshot loaded with partial data:",
      queryErrors.map(([name, error]) => `${name}: ${error?.message ?? "unknown error"}`),
    );
  }

  const employeesBySchedule = buildEmployeesBySchedule(
    employeeRows,
    (employeeCompetenciesResult.data as EmployeeCompetencyRow[] | null) ?? [],
  );
  const scheduleCompetencyRows = (scheduleCompetenciesResult.data as ScheduleCompetencyRow[] | null) ?? [];
  const mappedSchedules = mapSchedules(
    (schedulesResult.data as ScheduleRow[] | null) ?? [],
    employeesBySchedule,
    scheduleCompetencyRows,
  );

  return {
    month,
    productionUnits: mapProductionUnits((unitsResult.data as ProductionUnitRow[] | null) ?? []),
    competencies: mapCompetencies([...competencyRowsById.values()]),
    timeCodes: mapTimeCodes([...timeCodeRowsById.values()]),
    schedules: mappedSchedules,
    unassignedEmployees: mapUnassignedEmployees(
      employeeRows,
      (employeeCompetenciesResult.data as EmployeeCompetencyRow[] | null) ?? [],
    ),
    assignments: mapAssignments(filteredAssignmentRows),
    projectedAssignments: buildProjectedSubScheduleAssignments({
      schedules: mappedSchedules,
      subSchedules: mapSubSchedules(subScheduleRows, subScheduleCompetencyRows),
      subScheduleAssignments: mappedSubScheduleAssignments,
    }),
    overtimeClaims: mapOvertimeClaims((overtimeClaimsResult.data as OvertimeClaimRow[] | null) ?? []),
    manualOvertimePostings: mapManualOvertimePostings(
      (manualOvertimePostingsResult.data as ManualOvertimePostingRow[] | null) ?? [],
    ),
    completedSets: mapCompletedSets((completedSetsResult.data as CompletedSetRow[] | null) ?? []),
    subSchedules: mapSubSchedules(subScheduleRows, subScheduleCompetencyRows),
    subScheduleAssignments: mappedSubScheduleAssignments,
    subScheduleMembers: [],
  };
}

type ScheduleReferenceSnapshotOptions = {
  requireCompleteSnapshot?: boolean;
  mobileWeek?: { start: string; employeeId: string | null; teamId: string | null };
  includeEmployeeCompetencies?: boolean;
  includeCompetencies?: boolean;
  includeTimeCodes?: boolean;
  includeSubSchedules?: boolean;
  includeAssignments?: boolean;
  includeSubScheduleAssignments?: boolean;
  includeOvertimeClaims?: boolean;
  includeOvertimeClaimScope?: boolean;
  includeManualOvertimePostings?: boolean;
  includeCompletedSets?: boolean;
  includeProjectedAssignments?: boolean;
  includeAwayAssignments?: boolean;
  assignmentWindow?: "month" | "extended" | "schedule-page" | "all-schedule-sets";
  completedSetWindow?: "month" | "extended";
  scheduleSelection?: ScheduleSelection;
};

/**
 * Loads a narrower schedule/roster snapshot for pages and actions that do not
 * need the full scheduler board state.
 */
/**
 * Deduplicates the snapshot across one React render.
 *
 * `cache()` keys on its arguments by identity, and every call site passes a
 * fresh options object, so caching the public function directly would never
 * hit. The scope and the options are serialised to strings instead — which is
 * what the scope-key helpers above were written for — and the session is
 * rebuilt from the key, carrying only the fields `applySessionScope` reads.
 *
 * Note the limit: `cache()` only memoises inside a React render scope, so two
 * calls from the same server action still load twice. Server actions that need
 * to share a snapshot must hand it over themselves, as the overtime sweep does
 * for the shortfall reconcile.
 */
const loadScheduleReferenceSnapshot = cache(async function loadScheduleReferenceSnapshot(
  month: string,
  scopeKey: string,
  optionsKey: string,
) {
  const session = sessionFromScopeCacheKey(JSON.parse(scopeKey) as ScopeCacheKey);
  const options = JSON.parse(optionsKey) as ScheduleReferenceSnapshotOptions;

  return runScheduleReferenceSnapshot(month, session, options);
});

export async function getScheduleReferenceSnapshot(
  month: string,
  session?: AppSession | null,
  options: ScheduleReferenceSnapshotOptions = {},
) {
  // Sorted, so two option objects that differ only in key order share a key.
  const optionsKey = JSON.stringify(
    Object.fromEntries(Object.entries(options).sort(([left], [right]) => left.localeCompare(right))),
  );

  return loadScheduleReferenceSnapshot(month, JSON.stringify(toScopeCacheKey(session)), optionsKey);
}

type OvertimeReferences = {
  employees: (Omit<EmployeeRow, "email"> & { qualifications: { competency_id: string }[] })[];
  schedules: (ScheduleRow & { links: { competency_id: string }[] })[];
  sub_schedules: (SubScheduleRow & { links: { competency_id: string }[] })[];
  competencies: CompetencyRow[];
  time_codes: TimeCodeRow[];
};

// One company row, with sibling collections rather than a cartesian join.
// Scope the embedded links independently: their legacy scope may differ from
// that of the employee or schedule they point to.
async function readOvertimeReferences(db: DataClient, session: AppSession) {
  if (!session.companyId) throw new Error("Overtime scope unavailable.");
  const endRoster = startStage("roster");
  const query = db.from("companies").select(`
    schedules!company_id(
      id, name, start_date, day_shift_days, night_shift_days, off_days, is_active, company_id, site_id, business_area_id,
      links:schedule_competencies!schedule_id(competency_id)
    ),
    employees!company_id(
      id, schedule_id, first_name, last_name, role_title, company_id, site_id, business_area_id,
      qualifications:employee_competencies!employee_id(competency_id)
    ),
    competencies!company_id(id, code, label, color_token, required_staff, company_id, site_id, business_area_id),
    time_codes!company_id(id, code, label, color_token, usage_mode, work_status, company_id, site_id, business_area_id),
    sub_schedules!company_id(
      id, name, summary_time_code_id, is_archived, company_id, site_id, business_area_id,
      links:sub_schedule_competencies!sub_schedule_id(competency_id)
    )
  `).eq("id", session.companyId)
    .eq("employees.is_active", true)
    .order("name", { referencedTable: "schedules" })
    .order("last_name", { referencedTable: "employees" })
    .order("first_name", { referencedTable: "employees" })
    .order("id", { referencedTable: "employees" })
    .order("code", { referencedTable: "competencies" })
    .order("code", { referencedTable: "time_codes" })
    .order("is_archived", { referencedTable: "sub_schedules" })
    .order("name", { referencedTable: "sub_schedules" });
  for (const path of [
    "schedules", "schedules.links", "employees", "employees.qualifications",
    "competencies", "time_codes", "sub_schedules", "sub_schedules.links",
  ]) {
    applySessionScope(query, session, path + ".");
  }

  const { data, error } = await query.overrideTypes<OvertimeReferences[], { merge: false }>();
  const refs = data?.[0];
  if (error || !refs) throw new Error("Could not load overtime roster.");

  // Embedded arrays have a separate row limit per parent. If the roster
  // reaches that limit, continue paging it in the same deterministic order.
  if (refs.employees.length === SUPABASE_PAGE_SIZE) {
    const page = applySessionScope(db.from("employees").select(`
      id, schedule_id, first_name, last_name, role_title, company_id, site_id, business_area_id,
      qualifications:employee_competencies!employee_id(competency_id)
    `), session).eq("is_active", true).order("last_name").order("first_name").order("id");
    applySessionScope(page, session, "qualifications.");
    const rest = await fetchAllRows<OvertimeReferences["employees"][number]>({
      range: (from, to) => page.range(from + SUPABASE_PAGE_SIZE, to + SUPABASE_PAGE_SIZE),
    });
    if (rest.error) throw new Error("Could not load overtime roster.");
    refs.employees.push(...rest.data);
  }
  const employeeRows = refs.employees.map(({ qualifications, ...row }) => ({ ...row, email: null }));
  const qualifications = refs.employees.flatMap(employee =>
    employee.qualifications.map(link => ({ employee_id: employee.id, competency_id: link.competency_id })),
  );
  const links = refs.schedules.flatMap(team =>
    team.links.map(link => ({ schedule_id: team.id, competency_id: link.competency_id })),
  );
  const subLinks = refs.sub_schedules.flatMap(team =>
    team.links.map(link => ({ sub_schedule_id: team.id, competency_id: link.competency_id })),
  );
  const schedules = mapSchedules(refs.schedules, buildEmployeesBySchedule(employeeRows, qualifications), links);
  endRoster?.();
  return [
    { schedules, employeeRows, unassignedEmployees: [] as Employee[], errors: [] },
    { data: refs.competencies, error: null },
    { data: refs.time_codes, error: null },
    { data: refs.sub_schedules, error: null },
    { data: subLinks, error: null },
  ] as const;
}

async function runScheduleReferenceSnapshot(
  monthInput: string | Promise<string>,
  session: AppSession | null,
  options: ScheduleReferenceSnapshotOptions,
): Promise<SchedulerSnapshot & { scheduleEmployeeOrderBySchedule?: Record<string, string[]> }> {
  const supabase = getDataClient();

  if (!supabase) {
    console.error("Schedule reference snapshot unavailable: SUPABASE_SERVICE_ROLE_KEY is missing or invalid.");
    if (options.requireCompleteSnapshot) throw new Error("Schedule data unavailable");
    return emptySnapshot(await monthInput);
  }

  const {
    includeEmployeeCompetencies = true,
    includeCompetencies = true,
    includeTimeCodes = true,
    includeSubSchedules = true,
    includeAssignments = false,
    includeSubScheduleAssignments = false,
    includeOvertimeClaims = false,
    includeManualOvertimePostings = false,
    includeCompletedSets = false,
    includeProjectedAssignments = false,
    includeAwayAssignments = false,
    assignmentWindow = "month",
    completedSetWindow = "month",
    scheduleSelection,
  } = options;

  const readManualPostings = (month: string) =>
    applySessionScope(
      supabase
        .from("manual_overtime_postings")
        .select("id, schedule_id, sub_schedule_id, competency_id, time_code_id, slot_count, month_key, shift_kind, posting_dates, created_at, company_id, site_id, business_area_id"),
      session,
    ).eq("month_key", month);

  // Batch 1 — the scoped schedule/employee reference plus every reference query
  // that does not depend on the resolved employee list or data window. Running
  // them together means these reads no longer wait on the reference round-trip.
  const endReferences = startStage("references");
  const forOvertime = assignmentWindow === "all-schedule-sets";
  const references = forOvertime && session ? readOvertimeReferences(supabase, session) : Promise.all([
    getScopedSchedulesWithEmployees(session, {
      includeEmployeeCompetencies,
    }),
    includeCompetencies
      ? applySessionScope(
          supabase.from("competencies").select("id, code, label, color_token, required_staff, company_id, site_id, business_area_id"),
          session,
        ).order("code")
      : Promise.resolve({ data: [], error: null }),
    includeTimeCodes
      ? applySessionScope(
          supabase.from("time_codes").select("id, code, label, color_token, usage_mode, work_status, company_id, site_id, business_area_id"),
          session,
        ).order("code")
      : Promise.resolve({ data: [], error: null }),
    includeSubSchedules
      ? applySessionScope(
          supabase
            .from("sub_schedules")
            .select("id, name, summary_time_code_id, is_archived, company_id, site_id, business_area_id"),
          session,
        )
          .order("is_archived")
          .order("name")
      : Promise.resolve({ data: [], error: null }),
    includeSubSchedules && assignmentWindow !== "schedule-page"
      ? applySessionScope(
          supabase
            .from("sub_schedule_competencies")
            .select("sub_schedule_id, competency_id, company_id, site_id, business_area_id"),
          session,
        )
      : Promise.resolve({ data: [], error: null }),
  ]);
  const [referenceResults, earlyManualPostings, month] = await Promise.all([
    references,
    includeManualOvertimePostings && typeof monthInput === "string" ? readManualPostings(monthInput) : null,
    monthInput,
  ]);
  const [scheduleReference, competenciesResult, timeCodesResult, subSchedulesResult, subScheduleCompetenciesResult] =
    referenceResults;

  endReferences?.();
  const completedMonths =
    completedSetWindow === "extended" ? getExtendedMonthBounds(month).windowMonths : [month];
  if (!scheduleReference) {
    if (options.mobileWeek || options.requireCompleteSnapshot) throw new Error("Schedule roster unavailable");
    return emptySnapshot(month);
  }

  // Do not fall back to someone else's crew for a worker without a home team.
  // Resolve the current employee from the same scoped roster we render.
  const mobile = options.mobileWeek;
  const mobileTeams = mobile && session && resolveMobileTeams(
    scheduleReference.schedules, { ...mobile, role: session.role }, mobile.teamId,
  );
  if (mobile && !mobileTeams?.selected) {
    if (scheduleReference.errors.some(([, error]) => error)) throw new Error("Mobile roster unavailable");
    return emptySnapshot(month);
  }
  const resolvedScheduleDataScheduleId = mobileTeams?.selected?.id ?? (
    scheduleSelection ? resolvePreferredScheduleId(scheduleReference.schedules, scheduleSelection) : null
  );
  const scheduleForDataWindow = resolvedScheduleDataScheduleId
    ? scheduleReference.schedules.find((schedule) => schedule.id === resolvedScheduleDataScheduleId) ?? null
    : null;
  const includePersonal = mobileTeams?.hasPersonal && mobileTeams.selected === mobileTeams.home;
  const { monthStart: windowStart, monthEnd } =
    mobile
      ? { monthStart: mobile.start, monthEnd: offsetDate(mobile.start, includePersonal ? 20 : 6) }
      : assignmentWindow === "extended"
        ? getExtendedMonthBounds(month)
        : assignmentWindow === "schedule-page"
          ? getSetAwareDateBounds(month, scheduleForDataWindow ? [scheduleForDataWindow] : [])
          : assignmentWindow === "all-schedule-sets"
            ? getSetAwareDateBounds(month, scheduleReference.schedules)
            : getMonthBounds(month);
  // A posting on the first can require a prior-night warning even when no
  // regular worked set spans the month boundary.
  const monthStart = forOvertime && windowStart === `${month}-01` ? offsetDate(windowStart, -1) : windowStart;
  const visibleEmployeeIds = scheduleReference.employeeRows.map((employee) => employee.id);
  const selectedScheduleEmployeeIds = scheduleForDataWindow?.employees.map((employee) => employee.id) ?? [];
  // Use the scoped employees and schedules, not legacy scope columns on
  // assignment rows (see getSchedulerSnapshot).
  const assignmentQuery = () => supabase.from("schedule_assignments")
    .select("employee_id, schedule_id, assignment_date, competency_id, time_code_id, notes, shift_kind")
    .gte("assignment_date", monthStart)
    .lte("assignment_date", monthEnd);

  // Batch 2 — reads that depend on the resolved employee list / data window.
  const endAssignments = startStage("assignments");
  const [
    assignmentsResult,
    awayAssignmentsResult,
    subScheduleAssignmentsResult,
    overtimeClaimsResult,
    completedSetsResult,
    scheduleEmployeeOrderBySchedule,
    manualOvertimePostingsResult,
  ] = await Promise.all([
    includeAssignments
      ? visibleEmployeeIds.length > 0
        ? (() => {
            const ordered = (query: ReturnType<typeof assignmentQuery>) =>
              query.order("assignment_date").order("employee_id").order("schedule_id", { nullsFirst: false });
            if (forOvertime) {
              return readOvertimeAssignments(visibleEmployeeIds, ids => ordered(assignmentQuery().in("employee_id", ids)));
            }
            let query = assignmentQuery().in("employee_id", visibleEmployeeIds);

            if (resolvedScheduleDataScheduleId) {
              query = query.eq("schedule_id", resolvedScheduleDataScheduleId);
            } else if (assignmentWindow === "schedule-page") {
              query = query.in("schedule_id", scheduleReference.schedules.map(team => team.id));
            }

            return fetchAllRows<AssignmentRow>(ordered(query));
          })()
        : Promise.resolve({ data: [], error: null })
      : Promise.resolve({ data: [], error: null }),
    // Work this crew's employees are doing on another schedule. The main
    // assignments read is pinned to one schedule_id, so overtime picked up
    // elsewhere never reaches the grid without a second pass.
    includeAwayAssignments && resolvedScheduleDataScheduleId && selectedScheduleEmployeeIds.length > 0
      ? fetchAllRows<AssignmentRow>(
          assignmentQuery()
            .in("employee_id", selectedScheduleEmployeeIds)
            .neq("schedule_id", resolvedScheduleDataScheduleId)
            .order("assignment_date")
            .order("employee_id")
            .order("schedule_id", { nullsFirst: false }),
        )
      : Promise.resolve({ data: [], error: null }),
    includeSubScheduleAssignments
      ? resolvedScheduleDataScheduleId && selectedScheduleEmployeeIds.length === 0
        ? Promise.resolve({ data: [], error: null })
        : (() => {
            let query = applySessionScope(
              supabase
                .from("sub_schedule_assignments")
                .select("id, sub_schedule_id, employee_id, assignment_date, competency_id, time_code_id, notes, company_id, site_id, business_area_id"),
              session,
            )
              .gte("assignment_date", monthStart)
              .lte("assignment_date", monthEnd);

            if (resolvedScheduleDataScheduleId) {
              query = query.in("employee_id", selectedScheduleEmployeeIds);
            }

            return fetchAllRows<SubScheduleAssignmentRow>(
              query
                .order("assignment_date")
                .order("employee_id")
                .order("sub_schedule_id"),
            );
          })()
      : Promise.resolve({ data: [], error: null }),
    includeOvertimeClaims
      ? (() => {
          let query = applySessionScope(
            supabase
              .from("overtime_claims")
              .select(options.includeOvertimeClaimScope
                ? "id, schedule_id, sub_schedule_id, employee_id, competency_id, time_code_id, assignment_date, manual_posting_id, company_id, site_id, business_area_id"
                : "id, schedule_id, sub_schedule_id, employee_id, competency_id, time_code_id, assignment_date, manual_posting_id"),
            session,
          )
            .gte("assignment_date", monthStart)
            .lte("assignment_date", monthEnd);

          if (resolvedScheduleDataScheduleId) {
            query = query.eq("schedule_id", resolvedScheduleDataScheduleId);
          }

          return fetchAllRows<OvertimeClaimRow>(
            query
              .order("assignment_date")
              .order("id"),
          );
        })()
      : Promise.resolve({ data: [], error: null }),
    includeCompletedSets
      ? (() => {
          let query = applySessionScope(
            supabase
              .from("completed_sets")
              .select("schedule_id, month_key, start_date, end_date, company_id, site_id, business_area_id"),
            session,
          ).in("month_key", completedMonths);

          if (resolvedScheduleDataScheduleId) {
            query = query.eq("schedule_id", resolvedScheduleDataScheduleId);
          }

          return query;
        })()
      : Promise.resolve({ data: [], error: null }),
    (scheduleSelection || mobile) && resolvedScheduleDataScheduleId
      ? getScheduleEmployeeOrder(session, resolvedScheduleDataScheduleId)
      : Promise.resolve({}),
    // Workers may have had to wait for the picker. Read only the chosen month.
    earlyManualPostings ?? (includeManualOvertimePostings ? readManualPostings(month) : { data: [], error: null }),
  ]);

  endAssignments?.();
  const queryErrors: Parameters<typeof logSnapshotQueryErrors>[1] = [
    ...(scheduleReference.errors ?? []),
    ["competencies", competenciesResult.error],
    ["time_codes", timeCodesResult.error],
    ["sub_schedules", subSchedulesResult.error],
    ["sub_schedule_competencies", subScheduleCompetenciesResult.error],
    ["schedule_assignments", assignmentsResult.error],
    ["schedule_assignments (away)", awayAssignmentsResult.error],
    ["sub_schedule_assignments", subScheduleAssignmentsResult.error],
    ["overtime_claims", overtimeClaimsResult.error],
    ["manual_overtime_postings", manualOvertimePostingsResult.error],
    ["completed_sets", completedSetsResult.error],
  ];
  logSnapshotQueryErrors("Schedule reference snapshot", queryErrors);
  if ((mobile || options.requireCompleteSnapshot) && queryErrors.some(([, error]) => error)) {
    throw new Error("Schedule data unavailable");
  }

  const assignmentRows = (assignmentsResult.data as AssignmentRow[] | null) ?? [];
  const subScheduleAssignmentRows = (subScheduleAssignmentsResult.data as SubScheduleAssignmentRow[] | null) ?? [];
  const mappedSubSchedules = includeSubSchedules
    ? mapSubSchedules(
        (subSchedulesResult.data as SubScheduleRow[] | null) ?? [],
        (subScheduleCompetenciesResult.data as SubScheduleCompetencyRow[] | null) ?? [],
      )
    : [];
  const mappedSubScheduleAssignments = includeSubScheduleAssignments
    ? mapSubScheduleAssignments(subScheduleAssignmentRows)
    : [];
  const filteredAssignmentRows =
    includeAssignments && includeSubScheduleAssignments
      ? filterAssignmentsShadowedBySubSchedules(
          assignmentRows.map((row) => ({
            employeeId: row.employee_id,
            date: row.assignment_date,
            row,
          })),
          mappedSubScheduleAssignments,
        ).map((entry) => entry.row)
      : assignmentRows;
  const mappedAssignments = includeAssignments ? mapAssignments(filteredAssignmentRows, forOvertime) : [];
  const endProjections = startStage("projections");
  const subScheduleProjections =
    includeProjectedAssignments && includeSubSchedules && includeSubScheduleAssignments
      ? buildProjectedSubScheduleAssignments({
          schedules: scheduleReference.schedules,
          subSchedules: mappedSubSchedules,
          subScheduleAssignments: mappedSubScheduleAssignments,
        })
      : [];
  const allowedAwayIds = mobile || scheduleSelection ? new Set(scheduleReference.schedules.map(schedule => schedule.id)) : null;
  const awayOvertimeProjections =
    includeProjectedAssignments && scheduleForDataWindow
      ? buildAwayOvertimeAssignments({
          schedule: scheduleForDataWindow,
          awayAssignments: mapAssignments((awayAssignmentsResult.data as AssignmentRow[] | null) ?? [])
            .filter(row => !allowedAwayIds || allowedAwayIds.has(row.scheduleId)),
          showWorkedShift: Boolean(mobile),
          // Sub-schedule work occupies the home cell too, so it counts as taken.
          homeAssignments: [...mappedAssignments, ...subScheduleProjections],
          scheduleNames: Object.fromEntries(
            scheduleReference.schedules.map((schedule) => [schedule.id, schedule.name]),
          ),
          timeCodes: mapTimeCodes((timeCodesResult.data as TimeCodeRow[] | null) ?? []),
        })
      : [];

  endProjections?.();
  return {
    month,
    ...(scheduleSelection || mobile ? { scheduleEmployeeOrderBySchedule } : {}),
    productionUnits: [],
    competencies: includeCompetencies
      ? mapCompetencies((competenciesResult.data as CompetencyRow[] | null) ?? [])
      : [],
    timeCodes: includeTimeCodes
      ? mapTimeCodes((timeCodesResult.data as TimeCodeRow[] | null) ?? [])
      : [],
    schedules: scheduleReference.schedules,
    unassignedEmployees: scheduleReference.unassignedEmployees,
    assignments: mappedAssignments,
    projectedAssignments: [...subScheduleProjections, ...awayOvertimeProjections],
    overtimeClaims: includeOvertimeClaims
      ? mapOvertimeClaims((overtimeClaimsResult.data as OvertimeClaimRow[] | null) ?? [])
      : [],
    manualOvertimePostings: includeManualOvertimePostings
      ? mapManualOvertimePostings((manualOvertimePostingsResult.data as ManualOvertimePostingRow[] | null) ?? [])
      : [],
    completedSets: includeCompletedSets
      ? mapCompletedSets((completedSetsResult.data as CompletedSetRow[] | null) ?? [])
      : [],
    subSchedules: mappedSubSchedules,
    subScheduleAssignments: mappedSubScheduleAssignments,
    subScheduleMembers: [],
  };
}

function metricsClient(session: AppSession) {
  const db = getDataClient();
  if (!db || !session.companyId || (session.role !== "admin" && session.role !== "leader")) {
    throw new Error("Metrics unavailable.");
  }
  return db;
}

export async function getMetricsReference(month: string, session: AppSession) {
  const db = metricsClient(session);
  const [teams, people, links, posts, codes] = await Promise.all([
    fetchAllRows<ScheduleRow>(applySessionScope(db.from("schedules")
      .select("id, name, start_date, day_shift_days, night_shift_days, off_days, is_active"), session)
      .order("name").order("id")),
    fetchAllRows<EmployeeRow & { is_active: boolean }>(applySessionScope(db.from("employees")
      .select("id, schedule_id, first_name, last_name, role_title, is_active"), session)
      .order("last_name").order("first_name").order("id")),
    fetchAllRows<EmployeeCompetencyRow>(applySessionScope(db.from("employee_competencies")
      .select("employee_id, competency_id"), session).order("employee_id").order("competency_id")),
    fetchAllRows<CompetencyRow>(applySessionScope(db.from("competencies")
      .select("id, code, label, color_token, required_staff"), session).order("code").order("id")),
    fetchAllRows<TimeCodeRow>(applySessionScope(db.from("time_codes")
      .select("id, code, label, color_token, usage_mode, work_status"), session).order("code").order("id")),
  ]);
  if (teams.error || people.error || links.error || posts.error || codes.error) {
    throw new Error("Could not load metrics roster.");
  }
  const active = buildEmployeesBySchedule(people.data.filter(person => person.is_active), links.data);
  const snapshot = emptySnapshot(month, {
    schedules: mapSchedules(teams.data, active, []),
    competencies: mapCompetencies(posts.data),
    timeCodes: mapTimeCodes(codes.data),
  });
  // Historical projections include former staff even though the roster does not.
  const teamIds = new Set(teams.data.map(team => team.id));
  const homes = new Map<string, string>();
  for (const person of people.data) {
    if (person.schedule_id && teamIds.has(person.schedule_id)) homes.set(person.id, person.schedule_id);
  }
  return { snapshot, homes };
}

/** A personal calendar has no roster, set builder, claims or display order. */
export async function getPersonalScheduleView(month: string, session: AppSession) {
  const { employeeId, scheduleId } = session;
  if (!employeeId) return { status: "unlinked" as const, days: [] };
  if (!scheduleId || !session.companyId) return { status: "unassigned" as const, days: [] };

  const supabase = getDataClient();
  if (!supabase) throw new Error("Personal schedule unavailable.");
  const monthDays = getWeeksForMonth(month).flatMap(week => week.days);
  const start = monthDays[0].date;
  const end = monthDays[monthDays.length - 1].date;
  const [employee, schedules, competencies, codes, assignments, subs] = await Promise.all([
    applySessionScope(supabase.from("employees").select("id, schedule_id"), session)
      .eq("id", employeeId).eq("schedule_id", scheduleId).eq("is_active", true).maybeSingle(),
    applySessionScope(supabase.from("schedules").select("id, name, start_date, day_shift_days, night_shift_days, off_days"), session),
    applySessionScope(supabase.from("competencies").select("id, code, color_token"), session),
    applySessionScope(supabase.from("time_codes").select("id, code, label, color_token, work_status"), session),
    fetchAllRows<AssignmentRow>(
      supabase.from("schedule_assignments")
        .select("employee_id, schedule_id, assignment_date, shift_kind, competency_id, time_code_id, notes")
        .eq("employee_id", employeeId).gte("assignment_date", start).lte("assignment_date", end)
        .order("assignment_date").order("schedule_id"),
    ),
    fetchAllRows<SubScheduleAssignmentRow & { sub: SubScheduleRow }>(
      applySessionScope(supabase.from("sub_schedule_assignments")
        .select("id, employee_id, sub_schedule_id, assignment_date, competency_id, time_code_id, notes, company_id, site_id, business_area_id, sub:sub_schedules!sub_schedule_id!inner(id, name, summary_time_code_id, company_id, site_id, business_area_id)"), session)
        .eq("employee_id", employeeId).gte("assignment_date", start).lte("assignment_date", end)
        .order("assignment_date").order("sub_schedule_id"),
    ),
  ]);
  if ([employee, schedules, competencies, codes, assignments, subs].some(result => result.error)) {
    throw new Error("Personal schedule unavailable.");
  }
  if (!employee.data) return { status: "unassigned" as const, days: [] };
  const teams = mapSchedules(schedules.data, buildEmployeesBySchedule([employee.data], []), []);
  const home = teams.find(team => team.id === scheduleId);
  if (!home) return { status: "unassigned" as const, days: [] };

  // Fetch the calendar in one batch, then keep the same off-month set tails
  // the team grid exposes. Do not reinterpret another team's rows as home work.
  const { monthStart, monthEnd } = getSetAwareDateBounds(month, [home]);
  const inWindow = (row: { assignment_date: string }) => row.assignment_date >= monthStart && row.assignment_date <= monthEnd;
  const scheduleNames = Object.fromEntries(teams.map(team => [team.id, team.name]));
  const rows = mapAssignments(assignments.data.filter(row =>
    inWindow(row) && row.schedule_id && Object.hasOwn(scheduleNames, row.schedule_id),
  ));
  const subRows = subs.data.filter(row => inWindow(row) && row.sub.company_id === row.company_id &&
    row.sub.site_id === row.site_id && row.sub.business_area_id === row.business_area_id);
  const subScheduleAssignments = mapSubScheduleAssignments(subRows);
  const projected = buildProjectedSubScheduleAssignments({
    schedules: [home],
    subSchedules: mapSubSchedules(subRows.map(row => row.sub), []),
    subScheduleAssignments,
  });
  const stored = filterAssignmentsShadowedBySubSchedules(
    rows.filter(row => row.scheduleId === scheduleId), subScheduleAssignments,
  );
  const timeCodes = mapTimeCodes(codes.data);
  const away = buildAwayOvertimeAssignments({
    schedule: home, awayAssignments: rows, homeAssignments: [...stored, ...projected], scheduleNames, timeCodes,
  });
  return {
    status: "ready" as const,
    days: buildPersonalMonth({
      employeeId, scheduleId, monthDays, assignments: stored, projectedAssignments: [...projected, ...away],
      competencies: mapCompetencies(competencies.data), timeCodes,
    }),
  };
}

function gridSchedule(schedule: Schedule, keep: (employee: Employee) => boolean, includeQualifications: boolean): GridSchedule {
  const { id, name, startDate, dayShiftDays, nightShiftDays, offDays } = schedule;
  return {
    id, name, startDate, dayShiftDays, nightShiftDays, offDays,
    competencyIds: includeQualifications ? schedule.competencyIds : [],
    employees: schedule.employees.filter(keep).map(({ id, firstName, lastName, name, role, scheduleId, competencyIds }) =>
      ({ id, firstName, lastName, name, role, scheduleId, competencyIds })),
  };
}

export async function getTemporaryLoanSchedules(session: AppSession) {
  if (!session.companyId || session.role === "worker") return null;
  const roster = await getScopedSchedulesWithEmployees(session, { includeEmployeeCompetencies: true });
  if (!roster || roster.errors.some(([, error]) => error)) return null;
  return roster.schedules.map(schedule => gridSchedule(schedule, () => true, true));
}

export const getSchedulePageSnapshot = cache(async function getSchedulePageSnapshot(
  month: string,
  session?: AppSession | null,
  selectedScheduleId?: string | null,
): Promise<SchedulePageSnapshot> {
  // "all" renders every schedule stacked read-only, so nothing is scoped to a
  // single schedule and all assignments are returned unfiltered.
  // The reference cache only retains organization scope. Pass the selection
  // inputs separately so the query and the rendered grid agree on fallbacks.
  const requestedId = selectedScheduleId?.trim() || null;
  const selection = requestedId === ALL_SCHEDULES_PARAM ? undefined : {
    requestedId,
    homeId: session?.scheduleId ?? null,
    employeeId: session?.employeeId ?? null,
  };
  const snapshot = await getScheduleReferenceSnapshot(month, session, {
    includeEmployeeCompetencies: Boolean(selection),
    // A partial Team read must not replace a good preview or enable editing.
    requireCompleteSnapshot: Boolean(selection),
    includeCompetencies: true,
    includeTimeCodes: true,
    includeSubSchedules: true,
    includeAssignments: true,
    includeSubScheduleAssignments: true,
    includeProjectedAssignments: true,
    includeAwayAssignments: Boolean(selection),
    includeOvertimeClaims: Boolean(selection),
    includeCompletedSets: Boolean(selection),
    assignmentWindow: "schedule-page",
    completedSetWindow: "extended",
    scheduleSelection: selection,
  });
  const endShape = startStage("shape");
  const filterScheduleId = selection ? resolvePreferredScheduleId(snapshot.schedules, selection) : null;
  const resolvedSelectedScheduleId = selection ? filterScheduleId : ALL_SCHEDULES_PARAM;
  const assignments = filterScheduleId
    ? snapshot.assignments.filter((assignment) => assignment.scheduleId === filterScheduleId)
    : snapshot.assignments;
  const projectedAssignments = filterScheduleId
    ? snapshot.projectedAssignments.filter((assignment) => assignment.scheduleId === filterScheduleId)
    : snapshot.projectedAssignments;
  const overtimeClaims = filterScheduleId
    ? snapshot.overtimeClaims.filter((claim) => claim.scheduleId === filterScheduleId)
    : snapshot.overtimeClaims;
  const completedSets = filterScheduleId
    ? snapshot.completedSets.filter((set) => set.scheduleId === filterScheduleId)
    : snapshot.completedSets;
  const claimsByScheduleDateCompetency: Record<string, OvertimeClaim[]> = {};
  const needed = new Set<string>();
  for (const claim of overtimeClaims) {
    needed.add(claim.employeeId);
    const bucket = `${claim.scheduleId}:${claim.date}:${claim.competencyId ?? ""}`;
    (claimsByScheduleDateCompetency[bucket] ??= []).push(claim);
  }
  const visitorKeys: string[] = [];
  if (filterScheduleId) {
    const home = snapshot.schedules.find(team => team.id === filterScheduleId);
    const homeIds = new Set(home?.employees.map(employee => employee.id));
    for (const row of assignments) {
      if (!homeIds.has(row.employeeId) && row.date.startsWith(month)) {
        visitorKeys.push(createAssignmentKey(row.scheduleId, row.employeeId, row.date));
        needed.add(row.employeeId);
      }
      // Generated comments can reference partners with no cell on this team.
      if (row.notes?.startsWith("MUT|")) {
        const partner = parseMutualAssignmentNote(row.notes).partnerEmployeeId;
        if (partner) needed.add(partner);
      } else if (row.notes?.startsWith("OT|")) {
        const { claimantEmployeeId, swapEmployeeId } = parseOvertimeAssignmentNote(row.notes);
        if (claimantEmployeeId) needed.add(claimantEmployeeId);
        if (swapEmployeeId) needed.add(swapEmployeeId);
      }
    }
  }
  const view: SchedulePageSnapshot = {
    month: snapshot.month,
    selectedScheduleId: resolvedSelectedScheduleId,
    schedules: snapshot.schedules.map(schedule => gridSchedule(
      schedule,
      employee => !selection || schedule.id === filterScheduleId || needed.has(employee.id),
      schedule.id === filterScheduleId,
    )),
    subSchedules: selection && session?.role !== "worker"
      ? snapshot.subSchedules.map(({ id, name, isArchived }) => ({ id, name, isArchived }))
      : [],
    competencies: snapshot.competencies,
    timeCodes: snapshot.timeCodes,
    scheduleEmployeeOrderBySchedule: snapshot.scheduleEmployeeOrderBySchedule ?? {},
    visitorKeys,
    claimsByScheduleDateCompetency,
    completedSets,
    assignmentIndex: buildAssignmentIndex(assignments),
    projectedAssignmentIndex: buildProjectedAssignmentIndex(projectedAssignments),
    completedSetDateKeys: filterScheduleId
      ? Array.from(getCompletedSetDatesForMonth(completedSets, filterScheduleId, getMonthDays(month)))
      : [],
  };
  endShape?.();
  return view;
});

const overtimeBoardOptions = {
  includeAssignments: true,
  includeSubScheduleAssignments: true,
  includeOvertimeClaims: true,
  includeManualOvertimePostings: true,
  includeCompletedSets: true,
  // Include the tails of straddling sets, not two entire adjacent months.
  assignmentWindow: "all-schedule-sets",
  completedSetWindow: "extended",
} satisfies ScheduleReferenceSnapshotOptions;

export async function getOvertimePageData(
  currentMonth: string,
  requestedMonth: string | undefined,
  session: AppSession,
  { requireCompleteSnapshot = false } = {},
) {
  if (!session.companyId) throw new Error("Overtime scope unavailable.");
  const postingMonths = session.role === "worker"
    ? []
    : Array.from({ length: 13 }, (_, index) => shiftMonthKey(currentMonth, index));
  const discovery = measureLoader("overtime.picker", session.role, () =>
    getOvertimeMonths(currentMonth, postingMonths, session),
  );
  const preferred = requestedMonth || currentMonth;
  // Start the roster immediately. Only a manager's posting window is guaranteed
  // to exist before discovery; never start a speculative second board.
  const selected = postingMonths.includes(preferred)
    ? preferred
    : discovery.then(months => {
        if (months.includes(preferred)) return preferred;
        return months.includes(currentMonth) ? currentMonth : months[0];
      });
  const [availableMonths, snapshot] = await Promise.all([
    discovery,
    measureLoader("overtime.board", session.role, () =>
      runScheduleReferenceSnapshot(selected, session, { ...overtimeBoardOptions, requireCompleteSnapshot }),
    ),
  ]);
  return { availableMonths, snapshot: { ...snapshot, unassignedEmployees: [] } };
}

export async function getFutureOvertimeClaimsForEmployee(employeeId: string, today: string, session: AppSession) {
  if (!session.companyId || !employeeId || (session.role === "worker" && session.employeeId !== employeeId)) {
    throw new Error("Invalid overtime viewer.");
  }

  const supabase = getDataClient();
  if (!supabase) throw new Error("Overtime claims unavailable.");

  if (session.role !== "worker") {
    // Claim As is limited to active members of the viewer's scoped roster.
    const employee = await applySessionScope(supabase.from("employees").select("id"), session)
      .eq("id", employeeId).eq("is_active", true).not("schedule_id", "is", null).maybeSingle();
    if (employee.error || !employee.data) throw new Error("Employee unavailable.");
  }

  const query = applySessionScope(
    supabase
      .from("overtime_claims")
      .select("id, schedule_id, sub_schedule_id, employee_id, competency_id, time_code_id, assignment_date, manual_posting_id"),
    session,
  )
    .eq("employee_id", employeeId)
    .gt("assignment_date", today)
    .order("assignment_date")
    .order("id");

  const result = await fetchAllRows<OvertimeClaimRow>(query);
  if (result.error) throw new Error("Could not load overtime claims.");
  return mapOvertimeClaims(result.data ?? []);
}

/**
 * The accounts linked to employees, for the Personnel roster.
 *
 * Kept beside the personnel snapshot rather than folded into `Employee`: an
 * account is a property of the profile, and every scheduling surface that reads
 * `Employee` has no use for it.
 */
export async function getEmployeeAccounts(session?: AppSession | null): Promise<EmployeeAccount[]> {
  const supabase = getDataClient();

  if (!supabase) {
    return [];
  }

  const result = await applySessionScope(
    supabase.from("profiles").select("id, email, role, employee_id, employee:employees!employee_id!inner(id)"),
    session,
  ).eq("employee.is_active", true);

  if (result.error) {
    logSnapshotQueryErrors("Employee accounts", [["profiles", result.error]]);
    return [];
  }

  const rows = (result.data as Array<{ id: string; email: string; role: AppRole; employee_id: string }> | null) ?? [];

  return rows.map((row) => ({
    profileId: row.id,
    employeeId: row.employee_id,
    email: row.email,
    role: row.role,
  }));
}

export async function getPersonnelSnapshot(month: string, session?: AppSession | null) {
  const supabase = getDataClient();

  if (!supabase) {
    console.error("Personnel snapshot unavailable: SUPABASE_SERVICE_ROLE_KEY is missing or invalid.");
    return emptySnapshot(month);
  }

  // Assignment history is only needed by the competency-removal dialog.
  const [roster, units, competencies, subs, subCompetencies] = await Promise.all([
    getScopedSchedulesWithEmployees(session, { includeEmployeeCompetencies: true }),
    applySessionScope(
      supabase.from("production_units").select("id, name, description, company_id, site_id, business_area_id"),
      session,
    ).order("name"),
    applySessionScope(
      supabase.from("competencies").select("id, code, label, color_token, required_staff, company_id, site_id, business_area_id"),
      session,
    ).order("code"),
    applySessionScope(
      supabase.from("sub_schedules").select("id, name, summary_time_code_id, is_archived, company_id, site_id, business_area_id"),
      session,
    ).order("name"),
    applySessionScope(
      supabase.from("sub_schedule_competencies").select("sub_schedule_id, competency_id, company_id, site_id, business_area_id"),
      session,
    ),
  ]);

  logSnapshotQueryErrors("Personnel snapshot", [
    ...(roster?.errors ?? []),
    ["production_units", units.error],
    ["competencies", competencies.error],
    ["sub_schedules", subs.error],
    ["sub_schedule_competencies", subCompetencies.error],
  ]);
  logScopedEmptyState(
    "Personnel snapshot",
    {
      schedules: roster?.schedules.length ?? 0,
      employees: roster?.employeeRows.length ?? 0,
      competencies: competencies.data?.length ?? 0,
    },
    session,
  );

  return emptySnapshot(month, {
    productionUnits: mapProductionUnits(units.data ?? []),
    competencies: mapCompetencies(competencies.data ?? []),
    schedules: roster?.schedules ?? [],
    unassignedEmployees: roster?.unassignedEmployees ?? [],
    subSchedules: mapSubSchedules(subs.data ?? [], subCompetencies.data ?? []),
  });
}

/**
 * Loads only the data the sub-schedule builder actually consumes.
 *
 * This intentionally skips base schedule assignments, overtime, manual OT
 * postings, and completed-set state because the overlay builder does not use
 * them.
 */
export async function getSubSchedulesSnapshot(month: string, session?: AppSession | null) {
  const supabase = getDataClient();

  if (!supabase) {
    console.error("Sub-schedules snapshot unavailable: SUPABASE_SERVICE_ROLE_KEY is missing or invalid.");
    return emptySnapshot(month);
  }

  const { monthStart, monthEnd } = getMonthBounds(month);
  const [
    scheduleReference,
    competenciesResult,
    timeCodesResult,
    subSchedulesResult,
    subScheduleCompetenciesResult,
    subScheduleAssignmentsResult,
    subScheduleMembersResult,
  ] = await Promise.all([
      getScopedSchedulesWithEmployees(session, { includeEmployeeCompetencies: true }),
      applySessionScope(
        supabase.from("competencies").select("id, code, label, color_token, required_staff, company_id, site_id, business_area_id"),
        session,
      ).order("code"),
      applySessionScope(
        supabase.from("time_codes").select("id, code, label, color_token, usage_mode, work_status, company_id, site_id, business_area_id"),
        session,
      ).order("code"),
      applySessionScope(
        supabase
          .from("sub_schedules")
          .select("id, name, summary_time_code_id, is_archived, carry_workers_across_months, company_id, site_id, business_area_id"),
        session,
      )
        .order("is_archived")
        .order("name"),
      applySessionScope(
        supabase
          .from("sub_schedule_competencies")
          .select("sub_schedule_id, competency_id, company_id, site_id, business_area_id"),
        session,
      ),
      fetchAllRows<SubScheduleAssignmentRow>(
        applySessionScope(
          supabase
            .from("sub_schedule_assignments")
            .select("id, sub_schedule_id, employee_id, assignment_date, competency_id, time_code_id, notes, company_id, site_id, business_area_id"),
          session,
        )
          .gte("assignment_date", monthStart)
          .lte("assignment_date", monthEnd)
          .order("assignment_date")
          .order("employee_id")
          .order("sub_schedule_id"),
      ),
      applySessionScope(
        supabase
          .from("sub_schedule_members")
          .select("sub_schedule_id, employee_id, company_id, site_id, business_area_id"),
        session,
      ),
    ]);

  logSnapshotQueryErrors("Sub-schedules snapshot", [
    ...(scheduleReference?.errors ?? []),
    ["competencies", competenciesResult.error],
    ["time_codes", timeCodesResult.error],
    ["sub_schedules", subSchedulesResult.error],
    ["sub_schedule_competencies", subScheduleCompetenciesResult.error],
    ["sub_schedule_assignments", subScheduleAssignmentsResult.error],
    ["sub_schedule_members", subScheduleMembersResult.error],
  ]);

  return emptySnapshot(month, {
    competencies: mapCompetencies((competenciesResult.data as CompetencyRow[] | null) ?? []),
    timeCodes: mapTimeCodes((timeCodesResult.data as TimeCodeRow[] | null) ?? []),
    schedules: scheduleReference?.schedules ?? [],
    subSchedules: mapSubSchedules(
      (subSchedulesResult.data as SubScheduleRow[] | null) ?? [],
      (subScheduleCompetenciesResult.data as SubScheduleCompetencyRow[] | null) ?? [],
    ),
    subScheduleAssignments: mapSubScheduleAssignments(
      (subScheduleAssignmentsResult.data as SubScheduleAssignmentRow[] | null) ?? [],
    ),
    subScheduleMembers: mapSubScheduleMembers(
      (subScheduleMembersResult.data as SubScheduleMemberRow[] | null) ?? [],
    ),
  });
}

type MetricProjection = Pick<MetricCell, "employeeId" | "date" | "notes"> & {
  subScheduleId: string;
  code: string | null;
};
type MetricRows = { main: MetricCell[]; sub: MetricProjection[]; claims: MetricClaim[] };
type MetricRangeResult = {
  main: [string, string, string | null, string | null, string | null, number[]][];
  sub: [string, string, string | null, string | null, number[]][];
  claims: [string, string | null, string | null, string][];
};

function expandMetricRows(start: string, data: MetricRangeResult): MetricRows {
  const dates = new Map<number, string>();
  function date(day: number) {
    if (!dates.has(day)) dates.set(day, shiftDateKey(start, day));
    return dates.get(day)!;
  }
  const main = data.main.flatMap(([employeeId, scheduleId, competencyId, timeCodeId, notes, days]) =>
    days.map(day => ({ employeeId, scheduleId, competencyId, timeCodeId, notes, date: date(day) }))
  );
  const sub = data.sub.flatMap(([employeeId, subScheduleId, code, notes, days]) =>
    days.map(day => ({ employeeId, subScheduleId, code, notes, date: date(day) }))
  );
  // Match the stable order of paged reads for tied rankings.
  const compare = (a: { date: string; employeeId: string }, b: typeof a) =>
    a.date.localeCompare(b.date) || a.employeeId.localeCompare(b.employeeId);
  main.sort((a, b) => compare(a, b) || a.scheduleId.localeCompare(b.scheduleId));
  sub.sort((a, b) => compare(a, b) || a.subScheduleId.localeCompare(b.subScheduleId));
  const claims = data.claims.map(([employeeId, scheduleId, competencyId, date]) =>
    ({ employeeId, scheduleId, competencyId, date }));
  return { main, sub, claims };
}

// Compatibility path for deployments without the grouped reader. Count once,
// then fetch disjoint pages with bounded concurrency and deterministic ordering.
async function metricCells(db: DataClient, session: AppSession, start: string, end: string) {
  const read = async (offset: number) => {
    const result = await applySessionScope(db.from("schedule_assignments")
      .select("employee_id, schedule_id, assignment_date, competency_id, time_code_id, notes",
        offset === 0 ? { count: "exact" } : {}), session)
      .gte("assignment_date", start).lte("assignment_date", end)
      .order("assignment_date").order("employee_id").order("schedule_id", { nullsFirst: false })
      .range(offset, offset + SUPABASE_PAGE_SIZE - 1);
    if (result.error) throw new Error("Could not read metric cells.");
    return { rows: result.data as AssignmentRow[], total: result.count as number | null };
  };
  const { rows, total } = await read(0);
  if (total == null) {
    while (rows.length && rows.length % SUPABASE_PAGE_SIZE === 0) {
      const next = await read(rows.length);
      if (!next.rows.length) break;
      rows.push(...next.rows);
    }
  } else {
    for (let offset = SUPABASE_PAGE_SIZE; offset < total; offset += 4 * SUPABASE_PAGE_SIZE) {
      const batch = [];
      for (let i = offset; i < total && batch.length < 4; i += SUPABASE_PAGE_SIZE) batch.push(read(i));
      for (const page of await Promise.all(batch)) rows.push(...page.rows);
    }
    if (rows.length !== total) throw new Error("Metrics history changed during loading.");
  }
  return rows.map(row => ({
    employeeId: row.employee_id, scheduleId: row.schedule_id ?? "", date: row.assignment_date,
    competencyId: row.competency_id, timeCodeId: row.time_code_id, notes: row.notes,
  }));
}

export async function getMetricsRange(start: string, end: string, session: AppSession): Promise<MetricRows> {
  const db = metricsClient(session);
  if (process.env.SCHWIFTY_METRICS_RPC === "1") {
    const { data, error } = await db.rpc("get_metrics_range_v1", {
      p_email: session.email, p_active_site_id: session.activeSiteId ?? null,
      p_active_business_area_id: session.activeBusinessAreaId ?? null, p_start: start, p_end: end,
    });
    if (error || !data) throw new Error("Could not read metrics history.");
    return expandMetricRows(start, data);
  }
  const [main, subs, claims] = await Promise.all([
    metricCells(db, session, start, end),
    fetchAllRows<SubScheduleAssignmentRow & { sub: { summary_time_code_id: string } | null }>(
      applySessionScope(applySessionScope(db.from("sub_schedule_assignments")
        .select("employee_id, assignment_date, sub_schedule_id, notes, sub:sub_schedules!sub_schedule_id(summary_time_code_id)"),
        session), session, "sub.")
        .gte("assignment_date", start).lte("assignment_date", end)
        .order("assignment_date").order("employee_id").order("sub_schedule_id"),
    ),
    fetchAllRows<OvertimeClaimRow>(applySessionScope(db.from("overtime_claims")
      .select("employee_id, schedule_id, competency_id, assignment_date"), session)
      .gte("assignment_date", start).lte("assignment_date", end).order("assignment_date").order("id")),
  ]);
  if (subs.error || claims.error) throw new Error("Could not read metrics history.");
  return {
    main,
    sub: subs.data.map(row => ({
      employeeId: row.employee_id, date: row.assignment_date, subScheduleId: row.sub_schedule_id,
      code: row.sub?.summary_time_code_id ?? null, notes: row.notes,
    })),
    claims: claims.data.map(row => ({
      employeeId: row.employee_id, date: row.assignment_date, scheduleId: row.schedule_id, competencyId: row.competency_id,
    })),
  };
}

export function projectMetricsHistory(homes: Map<string, string>, ...ranges: MetricRows[]): MetricsHistory {
  const sub = ranges.flatMap(range => range.sub);
  const assignments = filterAssignmentsShadowedBySubSchedules(ranges.flatMap(range => range.main), sub);
  for (const row of sub) {
    const scheduleId = homes.get(row.employeeId);
    if (!scheduleId || !row.code) continue;
    assignments.push({
      employeeId: row.employeeId, scheduleId, date: row.date,
      competencyId: null, timeCodeId: row.code, notes: row.notes,
    });
  }
  return { assignments, claims: ranges.flatMap(range => range.claims) };
}

/** The refreshed session already identifies the linked employee, if any. */
export async function getProfileSnapshot(session: AppSession): Promise<ProfileSnapshot> {
  const empty = { employee: null, schedule: null, competencies: [] };
  if (!session.employeeId || !session.companyId) return empty;

  const supabase = getDataClient();
  if (!supabase) {
    console.error("Profile snapshot unavailable: SUPABASE_SERVICE_ROLE_KEY is missing or invalid.");
    return empty;
  }

  // Scope the embedded records too. The shift is optional, but a competency
  // must have a matching qualification for this employee.
  const employeeQuery = applySessionScope(
    supabase.from("employees")
      .select("id, first_name, last_name, shift:schedules!schedule_id(id, name, day_shift_days, night_shift_days, off_days)")
      .eq("id", session.employeeId)
      .eq("is_active", true),
    session,
  );
  const competencyQuery = applySessionScope(
    supabase.from("competencies")
      .select("id, code, color_token, qualifications:employee_competencies!competency_id!inner(employee_id)")
      .eq("qualifications.employee_id", session.employeeId),
    session,
  );
  const [worker, qualified] = await Promise.all([
    applySessionScope(employeeQuery, session, "shift.").maybeSingle(),
    fetchAllRows<Pick<CompetencyRow, "id" | "code" | "color_token">>(
      applySessionScope(competencyQuery, session, "qualifications.").order("code").order("id"),
    ),
  ]);
  logSnapshotQueryErrors("Profile snapshot", [
    ["employees", worker.error],
    ["competencies", qualified.error],
  ]);
  if (!worker.data) return empty;

  const { id, first_name, last_name, shift } = worker.data;
  return {
    employee: { id, name: formatEmployeeDisplayName({ firstName: first_name ?? "", lastName: last_name ?? "" }) },
    schedule: shift ? {
      id: shift.id,
      name: shift.name,
      dayShiftDays: shift.day_shift_days,
      nightShiftDays: shift.night_shift_days,
      offDays: shift.off_days,
    } : null,
    competencies: qualified.data.map(row => ({
      id: row.id, code: row.code, colorToken: row.color_token ?? "slate",
    })),
  };
}

export async function getSchedulesSnapshot(month: string, session?: AppSession | null) {
  const supabase = getDataClient();

  if (!supabase) {
    console.error("Schedules snapshot unavailable: SUPABASE_SERVICE_ROLE_KEY is missing or invalid.");
    return emptySnapshot(month);
  }

  const scheduleReference = await getScopedSchedulesWithEmployees(session);

  logSnapshotQueryErrors("Schedules snapshot", scheduleReference?.errors ?? []);

  logScopedEmptyState(
    "Schedules snapshot",
    {
      schedules: scheduleReference?.schedules.length ?? 0,
      employees: scheduleReference?.employeeRows.length ?? 0,
    },
    session,
  );

  return {
    month,
    productionUnits: [],
    competencies: [],
    timeCodes: [],
    schedules: scheduleReference?.schedules ?? [],
    unassignedEmployees: scheduleReference?.unassignedEmployees ?? [],
    assignments: [],
    projectedAssignments: [],
    overtimeClaims: [],
    manualOvertimePostings: [],
    completedSets: [],
    subSchedules: [],
    subScheduleAssignments: [],
    subScheduleMembers: [],
  };
}

export async function getCompetenciesSnapshot(month: string, session?: AppSession | null) {
  const supabase = getDataClient();

  if (!supabase) {
    console.error("Competencies snapshot unavailable: SUPABASE_SERVICE_ROLE_KEY is missing or invalid.");
    return emptySnapshot(month);
  }

  const [
    competenciesResult,
    schedulesResult,
    scheduleCompetenciesResult,
    employeesResult,
    employeeCompetenciesResult,
    subSchedulesResult,
    subScheduleCompetenciesResult,
  ] = await Promise.all([
    applySessionScope(
      supabase.from("competencies").select("id, code, label, color_token, required_staff, company_id, site_id, business_area_id"),
      session,
    ).order("code"),
    applySessionScope(
      supabase.from("schedules").select("id, name, start_date, day_shift_days, night_shift_days, off_days, is_active, company_id, site_id, business_area_id"),
      session,
    ).order("name"),
    applySessionScope(
      supabase.from("schedule_competencies").select("schedule_id, competency_id, company_id, site_id, business_area_id"),
      session,
    ),
    applySessionScope(
      supabase
      .from("employees")
      .select(EMPLOYEE_SELECT_COLUMNS),
      session,
    )
      .eq("is_active", true)
      .order("last_name")
      .order("first_name"),
    applySessionScope(
      supabase.from("employee_competencies").select("employee_id, competency_id, company_id, site_id, business_area_id"),
      session,
    ),
    applySessionScope(
      supabase
        .from("sub_schedules")
        .select("id, name, summary_time_code_id, is_archived, company_id, site_id, business_area_id"),
      session,
    )
      .order("is_archived")
      .order("name"),
    applySessionScope(
      supabase
        .from("sub_schedule_competencies")
        .select("sub_schedule_id, competency_id, company_id, site_id, business_area_id"),
      session,
    ),
  ]);

  logSnapshotQueryErrors("Competencies snapshot", [
    ["competencies", competenciesResult.error],
    ["schedules", schedulesResult.error],
    ["schedule_competencies", scheduleCompetenciesResult.error],
    ["employees", employeesResult.error],
    ["employee_competencies", employeeCompetenciesResult.error],
    ["sub_schedules", subSchedulesResult.error],
    ["sub_schedule_competencies", subScheduleCompetenciesResult.error],
  ]);

  const employeesBySchedule = buildEmployeesBySchedule(
    (employeesResult.data as EmployeeRow[] | null) ?? [],
    (employeeCompetenciesResult.data as EmployeeCompetencyRow[] | null) ?? [],
  );
  const unassignedEmployees = mapUnassignedEmployees(
    (employeesResult.data as EmployeeRow[] | null) ?? [],
    (employeeCompetenciesResult.data as EmployeeCompetencyRow[] | null) ?? [],
  );
  const scheduleCompetencyRows = (scheduleCompetenciesResult.data as ScheduleCompetencyRow[] | null) ?? [];

  return {
    month,
    productionUnits: [],
    competencies: mapCompetencies((competenciesResult.data as CompetencyRow[] | null) ?? []),
    timeCodes: [],
    schedules: mapSchedules((schedulesResult.data as ScheduleRow[] | null) ?? [], employeesBySchedule, scheduleCompetencyRows),
    unassignedEmployees,
    assignments: [],
    projectedAssignments: [],
    overtimeClaims: [],
    manualOvertimePostings: [],
    completedSets: [],
    subSchedules: mapSubSchedules(
      (subSchedulesResult.data as SubScheduleRow[] | null) ?? [],
      (subScheduleCompetenciesResult.data as SubScheduleCompetencyRow[] | null) ?? [],
    ),
    subScheduleAssignments: [],
    subScheduleMembers: [],
  };
}

export async function getTimeCodesSnapshot(month: string, session?: AppSession | null) {
  const supabase = getDataClient();

  if (!supabase) {
    console.error("Time code snapshot unavailable: SUPABASE_SERVICE_ROLE_KEY is missing or invalid.");
    return emptySnapshot(month);
  }

  const timeCodesResult = await applySessionScope(
    supabase
    .from("time_codes")
    .select("id, code, label, color_token, usage_mode, work_status, company_id, site_id, business_area_id"),
    session,
  )
    .order("code");

  return {
    month,
    productionUnits: [],
    competencies: [],
    timeCodes: mapTimeCodes((timeCodesResult.data as TimeCodeRow[] | null) ?? []),
    schedules: [],
    unassignedEmployees: [],
    assignments: [],
    projectedAssignments: [],
    overtimeClaims: [],
    manualOvertimePostings: [],
    completedSets: [],
    subSchedules: [],
    subScheduleAssignments: [],
    subScheduleMembers: [],
  };
}

async function getOvertimeMonths(currentMonth: string, postingMonths: string[], session: AppSession) {
  const supabase = getDataClient();
  const fallback = postingMonths.length ? postingMonths : [currentMonth];
  if (!supabase || !session.companyId) return fallback;

  let discovered: string[];
  if (process.env.SCHWIFTY_OVERTIME_MONTHS_RPC === "1") {
    const { data, error } = await supabase.rpc("get_overtime_months_v1", {
      p_email: session.email,
      p_active_site_id: session.activeSiteId ?? null,
      p_active_business_area_id: session.activeBusinessAreaId ?? null,
      p_current_month: currentMonth,
    });
    if (error || !Array.isArray(data)) throw new Error("Could not load overtime months.");
    discovered = data;
  } else {
    // Compatibility path before the RPC migration. Page deterministically so
    // a busy month cannot exhaust the row cap and hide subsequent months.
    const readMonths = (table: "completed_sets" | "manual_overtime_postings") =>
      fetchAllRows<{ month_key: string }>(
        applySessionScope(supabase.from(table).select("month_key"), session)
          .gte("month_key", currentMonth).order("month_key").order("id"),
      );
    const [sets, claims, manual] = await Promise.all([
      readMonths("completed_sets"),
      fetchAllRows<{ assignment_date: string }>(
        applySessionScope(supabase.from("overtime_claims").select("assignment_date"), session)
          .gte("assignment_date", `${currentMonth}-01`).order("assignment_date").order("id"),
      ),
      readMonths("manual_overtime_postings"),
    ]);
    if (sets.error || claims.error || manual.error) return fallback;
    discovered = [
      ...sets.data.map(row => row.month_key),
      ...claims.data.map(row => getMonthKeyFromDate(row.assignment_date)),
      ...manual.data.map(row => row.month_key),
    ];
  }

  const months = [...new Set([...postingMonths, ...discovered.filter(month => month >= currentMonth)])].sort();
  return months.length ? months : fallback;
}

export async function getUserSchedulePins(email: string) {
  const supabase = getSupabaseAdminClient();

  if (!supabase || !email) {
    return {};
  }

  const profileResult = await supabase
    .from("profiles")
    .select("id")
    .eq("email", email)
    .maybeSingle();

  if (profileResult.error || !(profileResult.data as ProfileRow | null)?.id) {
    return {};
  }

  const pinsResult = await supabase
    .from("user_schedule_pins")
    .select("schedule_id, employee_id, sort_order")
    .eq("user_id", (profileResult.data as ProfileRow).id)
    .order("schedule_id")
    .order("sort_order");

  if (pinsResult.error) {
    return {};
  }

  return ((pinsResult.data as UserSchedulePinRow[] | null) ?? []).reduce<Record<string, string[]>>(
    (map, row) => {
      map[row.schedule_id] ??= [];
      map[row.schedule_id].push(row.employee_id);
      return map;
    },
    {},
  );
}

export async function getScheduleEmployeeOrder(session?: AppSession | null, scheduleId?: string) {
  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {};
  }

  const query = applySessionScope(
    supabase
      .from("schedule_employee_order")
      .select("schedule_id, employee_id"),
    session,
  );
  if (scheduleId) query.eq("schedule_id", scheduleId);
  const orderResult = await query.order("schedule_id").order("sort_order");

  if (orderResult.error) {
    return {};
  }

  return ((orderResult.data as ScheduleEmployeeOrderRow[] | null) ?? []).reduce<Record<string, string[]>>(
    (map, row) => {
      map[row.schedule_id] ??= [];
      map[row.schedule_id].push(row.employee_id);
      return map;
    },
    {},
  );
}

type MutualSettingsRow = {
  max_shifts_per_posting: number | null;
  posting_horizon_months: number;
  require_leader_approval: boolean;
};

/**
 * Defaults match the behaviour that was hardcoded before the settings table
 * existed, so an unconfigured scope — or one whose migration has not been
 * applied yet — behaves exactly as it did before.
 */
export const DEFAULT_MUTUAL_SETTINGS: MutualSettings = {
  maxShiftsPerPosting: null,
  postingHorizonMonths: 12,
  requireLeaderApproval: true,
};

export async function readMutualSettings(session?: AppSession | null): Promise<MutualSettings> {
  const supabase = getDataClient();

  if (!supabase) {
    return DEFAULT_MUTUAL_SETTINGS;
  }

  const result = await applySessionScope(
    supabase
      .from("mutual_settings")
      .select("max_shifts_per_posting, posting_horizon_months, require_leader_approval"),
    session,
  ).maybeSingle();

  const row = result.data as MutualSettingsRow | null;

  if (result.error || !row) {
    return DEFAULT_MUTUAL_SETTINGS;
  }

  return {
    maxShiftsPerPosting: row.max_shifts_per_posting,
    postingHorizonMonths: row.posting_horizon_months,
    requireLeaderApproval: row.require_leader_approval,
  };
}

// A partial page would make a real offer or one side of a swap disappear.
async function readMutualRows<T>(query: PaginatedQuery<T>) {
  const { data, error } = await fetchAllRows(query);
  if (error) throw new Error("Could not load all mutual shifts.");
  return data;
}

// Our generated IDs are a prefix plus UUID. Keep each IN filter below 5 KB
// and bound concurrent requests when a whole year's history is selected.
async function readMutualRowsById<T>(ids: string[], query: (batch: string[]) => PaginatedQuery<T>) {
  const rows: T[] = [];
  const batchSize = 80;
  for (let offset = 0; offset < ids.length; offset += 2 * batchSize) {
    const pending = [readMutualRows(query(ids.slice(offset, offset + batchSize)))];
    if (offset + batchSize < ids.length) {
      pending.push(readMutualRows(query(ids.slice(offset + batchSize, offset + 2 * batchSize))));
    }
    for (const batch of await Promise.all(pending)) rows.push(...batch);
  }
  return rows;
}

type MutualYearRows = {
  postingRows: MutualShiftPostingRow[];
  applications: MutualShiftApplicationRow[];
  postingDates: MutualShiftPostingDateRow[];
  applicationDates: MutualShiftApplicationDateRow[];
};

async function readMutualYear(supabase: DataClient, month: string, session: AppSession): Promise<MutualYearRows> {
  if (process.env.SCHWIFTY_MUTUAL_YEAR_RPC === "1") {
    const { data, error } = await supabase.rpc("get_mutual_year_v1", {
      p_email: session.email,
      p_active_site_id: session.activeSiteId ?? null,
      p_active_business_area_id: session.activeBusinessAreaId ?? null,
      p_year: Number(month.slice(0, 4)),
    });
    if (error || !data) throw new Error("Could not load the mutual year.");
    return data as MutualYearRows;
  }

  // The year selects postings, not individual days. A Dec/Jan swap must show
  // the complete exchange in either year, including all application dates.
  const { yearStart, yearEnd } = getYearBounds(month);
  const matches = await readMutualRows<{ posting_id: string }>(
    applySessionScope(supabase.from("mutual_shift_posting_dates").select("posting_id"), session)
      .gte("swap_date", yearStart)
      .lte("swap_date", yearEnd)
      .order("swap_date")
      .order("posting_id"),
  );
  const postingIds = Array.from(new Set(matches.map(row => row.posting_id)));
  if (!postingIds.length) return { postingRows: [], applications: [], postingDates: [], applicationDates: [] };

  const [postingRows, applicationRows, postingDates] = await Promise.all([
    readMutualRowsById<MutualShiftPostingRow>(postingIds, ids =>
      applySessionScope(
        supabase.from("mutual_shift_postings")
          .select("id, owner_employee_id, owner_schedule_id, status, month_key, accepted_application_id, owner_leader_approved_at, owner_leader_approved_by_name, applicant_leader_approved_at, applicant_leader_approved_by_name, created_at, company_id, site_id, business_area_id"),
        session,
      ).in("id", ids).order("created_at").order("id"),
    ),
    readMutualRowsById<MutualShiftApplicationRow>(postingIds, ids =>
      applySessionScope(
        supabase.from("mutual_shift_applications")
          .select("id, posting_id, applicant_employee_id, applicant_schedule_id, status, created_at, company_id, site_id, business_area_id"),
        session,
      ).in("posting_id", ids).order("created_at").order("id"),
    ),
    readMutualRowsById<MutualShiftPostingDateRow>(postingIds, ids =>
      applySessionScope(
        supabase.from("mutual_shift_posting_dates").select("posting_id, swap_date, shift_kind"),
        session,
      ).in("posting_id", ids).order("swap_date").order("posting_id"),
    ),
  ]);
  // Merge the independently ordered batches and ignore orphaned applications.
  postingRows.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const visibleIds = new Set(postingRows.map(row => row.id));
  const applications = applicationRows.filter(row => visibleIds.has(row.posting_id));
  const applicationDates = await readMutualRowsById<MutualShiftApplicationDateRow>(
    applications.map(row => row.id),
    ids => applySessionScope(
      supabase.from("mutual_shift_application_dates").select("application_id, swap_date, shift_kind"),
      session,
    ).in("application_id", ids).order("swap_date").order("application_id"),
  );

  return { postingRows, applications, postingDates, applicationDates };
}

export async function getMutualsSnapshot(month: string, session: AppSession, options: { requireRoster?: boolean } = {}): Promise<MutualsSnapshot> {
  const supabase = getDataClient();
  if (!supabase || !session.companyId) {
    if (options.requireRoster) throw new Error("Mutual roster unavailable");
    return { month, schedules: [], postings: [], settings: DEFAULT_MUTUAL_SETTINGS };
  }
  const [roster, settings, year] = await Promise.all([
    getScopedSchedulesWithEmployees(session),
    readMutualSettings(session),
    readMutualYear(supabase, month, session),
  ]);
  if (options.requireRoster && (!roster || roster.errors.some(([, error]) => error))) {
    throw new Error("Mutual roster unavailable");
  }
  const schedules = roster?.schedules ?? [];
  const { postingRows, applications, postingDates, applicationDates } = year;
  if (!postingRows.length) return { month, schedules, postings: [], settings };
  const employeeMap = getEmployeeMap(schedules);
  const scheduleMap = Object.fromEntries(schedules.map(schedule => [schedule.id, schedule]));

  const postingDatesById = postingDates.reduce<
    Record<string, MutualShiftPostingDateRow[]>
  >((map, row) => {
    map[row.posting_id] ??= [];
    map[row.posting_id].push(row);
    return map;
  }, {});

  const applicationDatesById = applicationDates.reduce<
    Record<string, MutualShiftApplicationDateRow[]>
  >((map, row) => {
    map[row.application_id] ??= [];
    map[row.application_id].push(row);
    return map;
  }, {});

  const applicationsByPostingId = applications.reduce<
    Record<string, MutualShiftApplication[]>
  >((map, row) => {
    const applicant = employeeMap[row.applicant_employee_id];
    const applicantSchedule = scheduleMap[row.applicant_schedule_id];

    map[row.posting_id] ??= [];
    map[row.posting_id].push({
      id: row.id,
      postingId: row.posting_id,
      applicantEmployeeId: row.applicant_employee_id,
      applicantEmployeeName: applicant?.name ?? "Unknown worker",
      applicantScheduleId: row.applicant_schedule_id,
      applicantScheduleName: applicantSchedule?.name ?? "Unknown shift",
      status: row.status,
      dates: (applicationDatesById[row.id] ?? []).map((entry) => entry.swap_date),
      shiftKinds: (applicationDatesById[row.id] ?? []).map((entry) => entry.shift_kind),
      createdAt: row.created_at,
      companyId: row.company_id,
      siteId: row.site_id,
      businessAreaId: row.business_area_id,
    });
    return map;
  }, {});

  const postings = postingRows.map<MutualShiftPosting>((row) => {
    const owner = employeeMap[row.owner_employee_id];
    const ownerSchedule = scheduleMap[row.owner_schedule_id];

    return {
      id: row.id,
      ownerEmployeeId: row.owner_employee_id,
      ownerEmployeeName: owner?.name ?? "Unknown worker",
      ownerScheduleId: row.owner_schedule_id,
      ownerScheduleName: ownerSchedule?.name ?? "Unknown shift",
      status: row.status,
      dates: (postingDatesById[row.id] ?? []).map((entry) => entry.swap_date),
      shiftKinds: (postingDatesById[row.id] ?? []).map((entry) => entry.shift_kind),
      month: row.month_key,
      createdAt: row.created_at,
      acceptedApplicationId: row.accepted_application_id,
      ownerLeaderApprovedAt: row.owner_leader_approved_at,
      ownerLeaderApprovedByName: row.owner_leader_approved_by_name,
      applicantLeaderApprovedAt: row.applicant_leader_approved_at,
      applicantLeaderApprovedByName: row.applicant_leader_approved_by_name,
      applications: (applicationsByPostingId[row.id] ?? []).sort(
        (left, right) => left.createdAt.localeCompare(right.createdAt),
      ),
      companyId: row.company_id,
      siteId: row.site_id,
      businessAreaId: row.business_area_id,
    };
  });

  return {
    month,
    schedules,
    postings,
    settings,
  };
}

/**
 * Just the number behind the bell.
 *
 * The shell used to read fifty whole rows to render a count, on every page.
 * This asks the database for the count instead.
 */
export async function countUnreadNotificationsForViewer(session: AppSession, options: { throwOnError?: boolean } = {}) {
  const supabase = getDataClient();

  if (!supabase || !session.employeeId) {
    return 0;
  }

  const run = (withLifecycle: boolean) => {
    let query = applySessionScope(
      supabase
        .from("notifications")
        .select("id", { count: "exact", head: true })
        .eq("recipient_employee_id", session.employeeId)
        .is("read_at", null),
      session,
    );

    if (withLifecycle) {
      query = query.is("dismissed_at", null).is("resolved_at", null);
    }

    return query;
  };

  let { count, error } = await run(true);

  // Before the lifecycle migration lands there is nothing to hide.
  if (error?.code === "42703") {
    ({ count, error } = await run(false));
  }

  if (error) {
    if (options.throwOnError) throw new Error("Could not load unread count.");
    console.error("Unread notification count failed to load:", error.message);
    return 0;
  }

  return count ?? 0;
}

export async function getNotificationsForViewer(
  session: AppSession,
  options: { unreadOnly?: boolean; limit?: number; throwOnError?: boolean } = {},
) {
  const supabase = getDataClient();

  if (!supabase || !session.employeeId) {
    return [];
  }

  const { unreadOnly = false, limit = 20 } = options;

  const run = (withLifecycle: boolean) => {
    let query = applySessionScope(
      supabase
        .from("notifications")
        .select(
          "id, recipient_employee_id, type, title, body, href, read_at, created_at, company_id, site_id, business_area_id",
        )
        .eq("recipient_employee_id", session.employeeId)
        .order("created_at", { ascending: false })
        .limit(limit),
      session,
    );

    if (withLifecycle) {
      query = query.is("dismissed_at", null).is("resolved_at", null);
    }

    if (unreadOnly) {
      query = query.is("read_at", null);
    }

    return query;
  };

  let { data, error } = await run(true);

  // Before the lifecycle migration lands there is nothing to hide, and an
  // empty bell would read as "no notifications" rather than as a missing
  // column.
  if (error?.code === "42703") {
    ({ data, error } = await run(false));
  }

  if (error) {
    if (options.throwOnError) throw new Error("Could not load notifications.");
    console.error("Notifications failed to load:", error.message);
    return [];
  }

  return mapNotifications((data as NotificationRow[] | null) ?? []);
}

export type RequiredOrganizationScope = {
  companyId: string;
  siteId: string;
  businessAreaId: string;
};

/**
 * Addresses for notification recipients, for the cleanup paths that hold only
 * employee ids.
 *
 * The scope is an explicit argument rather than an `AppSession` because
 * `applySessionScope` passes a query through untouched when the session has no
 * company, and `cleanupRemovedEmployeeCompetencyWork` has no session at all —
 * an optional-session reader there would quietly cross tenants.
 */
export async function getEmployeeContactsByIds(
  employeeIds: string[],
  scope: RequiredOrganizationScope,
): Promise<Map<string, EmployeeContact>> {
  const uniqueIds = Array.from(new Set(employeeIds));
  const supabase = getDataClient();

  if (!supabase || uniqueIds.length === 0) {
    return new Map();
  }

  const { data, error } = await supabase
    .from("employees")
    .select("id, email, first_name, last_name")
    .eq("is_active", true)
    .in("id", uniqueIds)
    .eq("company_id", scope.companyId)
    .eq("site_id", scope.siteId)
    .eq("business_area_id", scope.businessAreaId);

  if (error) {
    console.error("Notification recipient addresses failed to load:", error.message);
    return new Map();
  }

  const rows = (data as Array<{
    id: string;
    email: string | null;
    first_name: string | null;
    last_name: string | null;
  }> | null) ?? [];

  const overrides = await readNotificationEmailOverrides(uniqueIds);

  return new Map(
    rows.map((row) => {
      const nameParts: EmployeeNameParts = {
        firstName: row.first_name ?? "",
        lastName: row.last_name ?? "",
      };

      return [
        row.id,
        {
          email: resolveNotificationAddress({
            employeeEmail: row.email,
            override: overrides.get(row.id) ?? null,
          }).email,
          // A greeting, so the given name rather than the roster's "Last, First".
          name: nameParts.firstName.trim() || formatEmployeeDisplayName(nameParts),
        },
      ];
    }),
  );
}

/**
 * Who has asked for email, and for which notification types.
 *
 * Deliberately not scoped through `applySessionScope`: the table carries no
 * company/site/business-area columns, and that helper always filters on
 * `company_id`, so the query would 400 forever. The ids always arrive from an
 * already-scoped read, and `employees.id` is globally unique.
 *
 * Both failure directions now point the same way. Email is opt-in, so an empty
 * result — whether the migration has not landed or the read failed — means
 * nobody has asked for email and nothing is sent. Silence is the safe answer
 * when the subscriptions cannot be read.
 */
export async function readNotificationEmailSubscriptions(
  employeeIds: string[],
): Promise<{ ok: true; subscribed: Set<string> } | { ok: false }> {
  const uniqueIds = Array.from(new Set(employeeIds));
  const supabase = getDataClient();

  if (!supabase || uniqueIds.length === 0) {
    return { ok: true, subscribed: new Set() };
  }

  const { data, error } = await supabase
    .from("notification_email_subscriptions")
    .select("employee_id, notification_type")
    .in("employee_id", uniqueIds);

  if (error) {
    if (error.code === "42P01" || error.code === "PGRST205") {
      return { ok: true, subscribed: new Set() };
    }

    console.error("Notification email subscriptions could not be read, so no email was sent:", error.message);
    return { ok: false };
  }

  const rows = (data as Array<{ employee_id: string; notification_type: string }> | null) ?? [];

  return {
    ok: true,
    subscribed: new Set(rows.map((row) => buildSubscriptionKey(row.employee_id, row.notification_type))),
  };
}

/**
 * The notification addresses people have chosen for themselves.
 *
 * Absent for almost everyone, so a missing table or a failed read means "no
 * override" and mail carries on to the personnel address. That is the safe
 * direction here: the worst case is email arriving where it already did.
 */
export async function readNotificationEmailOverrides(
  employeeIds: string[],
): Promise<Map<string, NotificationEmailOverride>> {
  const uniqueIds = Array.from(new Set(employeeIds));
  const supabase = getDataClient();

  if (!supabase || uniqueIds.length === 0) {
    return new Map();
  }

  const { data, error } = await supabase
    .from("notification_email_overrides")
    .select("employee_id, email, verified_at, token_expires_at")
    .in("employee_id", uniqueIds);

  if (error) {
    if (error.code !== "42P01" && error.code !== "PGRST205") {
      console.error("Chosen notification addresses could not be read:", error.message);
    }

    return new Map();
  }

  const rows = (data as Array<{
    employee_id: string;
    email: string;
    verified_at: string | null;
    token_expires_at: string | null;
  }> | null) ?? [];

  return new Map(
    rows.map((row) => [
      row.employee_id,
      { email: row.email, verifiedAt: row.verified_at, tokenExpiresAt: row.token_expires_at },
    ]),
  );
}

/** The signed-in viewer's own address setting, for the settings page. */
export async function getNotificationEmailSettings(session: AppSession) {
  if (!session.employeeId) {
    return null;
  }

  const supabase = getDataClient();

  if (!supabase) {
    return null;
  }

  const employeeResult = await supabase
    .from("employees")
    .select("email")
    .eq("id", session.employeeId)
    .maybeSingle();
  const overrides = await readNotificationEmailOverrides([session.employeeId]);

  return resolveNotificationAddress({
    employeeEmail: (employeeResult.data as { email: string | null } | null)?.email ?? null,
    override: overrides.get(session.employeeId) ?? null,
  });
}

/**
 * The leaders who can approve for each crew.
 *
 * Found through `profiles.employee_id` to `employees.schedule_id`.
 * Admins are excluded deliberately — they can approve
 * either side, but telling every admin about every swap is noise.
 */
export async function getLeaderEmployeeIdsForSchedules(
  scheduleIds: string[],
  scope: RequiredOrganizationScope,
): Promise<Map<string, string[]>> {
  const uniqueIds = Array.from(new Set(scheduleIds.filter(Boolean)));
  const supabase = getDataClient();

  if (!supabase || uniqueIds.length === 0) {
    return new Map();
  }

  const profilesResult = await supabase
    .from("profiles")
    .select("employee_id")
    .eq("role", "leader")
    .not("employee_id", "is", null);

  if (profilesResult.error) {
    console.error("Shift leaders could not be read:", profilesResult.error.message);
    return new Map();
  }

  const leaderEmployeeIds = Array.from(
    new Set(
      ((profilesResult.data as Array<{ employee_id: string | null }> | null) ?? [])
        .map((row) => row.employee_id)
        .filter((id): id is string => Boolean(id)),
    ),
  );

  if (leaderEmployeeIds.length === 0) {
    return new Map();
  }

  const employeesResult = await supabase
    .from("employees")
    .select("id, schedule_id")
    .eq("is_active", true)
    .in("id", leaderEmployeeIds)
    .in("schedule_id", uniqueIds)
    .eq("company_id", scope.companyId)
    .eq("site_id", scope.siteId)
    .eq("business_area_id", scope.businessAreaId);

  if (employeesResult.error) {
    console.error("Shift leaders could not be matched to crews:", employeesResult.error.message);
    return new Map();
  }

  const bySchedule = new Map<string, string[]>();

  for (const row of (employeesResult.data as Array<{ id: string; schedule_id: string | null }> | null) ?? []) {
    if (!row.schedule_id) {
      continue;
    }

    bySchedule.set(row.schedule_id, [...(bySchedule.get(row.schedule_id) ?? []), row.id]);
  }

  return bySchedule;
}
