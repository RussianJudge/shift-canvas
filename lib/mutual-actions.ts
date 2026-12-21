import "server-only";
import { revalidatePath } from "next/cache";
import type {
  AppSession, ShiftKind,
  CreateMutualPostingInput,
  ApplyToMutualPostingInput,
  AcceptMutualApplicationInput,
  ApproveMutualPostingInput,
  RejectMutualPostingInput,
  WithdrawMutualPostingInput,
  WithdrawMutualApplicationInput,
} from "@/lib/types";
import { canAccessScope, scopeFromRow, toDatabaseScope, type ScopedDatabaseRow } from "@/lib/action-scope";
import { getScheduleReferenceSnapshot, readMutualSettings } from "@/lib/data";
import { findBestMutualCoverageCompetency } from "@/lib/mutual-coverage";
import { buildAcceptedMutualAssignmentRows, getMutualDateLimit, parseMutualAssignmentNote, type MutualAssignmentRow } from "@/lib/mutuals";
import { createAssignmentKey, getCurrentDateKey, getEmployeeMap, getScheduleById, shiftForDate, uniqueSortedDates } from "@/lib/scheduling";
import { BUSINESS_TIME_ZONE, createMutualApprovalNotifications, removeStaleOvertimeClaims, resolveMutualApprovalNotices } from "@/lib/schedule-effects";
import { getSupabaseAdminClient } from "@/lib/supabase";

type SupabaseAdminClient = NonNullable<ReturnType<typeof getSupabaseAdminClient>>;

/**
 * Upper bound only. The rule this replaced allowed any date in the current
 * calendar year, including past ones, so leaving the lower bound open keeps
 * back-dated corrections working exactly as before.
 */
function getMutualHorizonError(dates: string[], horizonMonths: number, label: string) {
  const limitKey = getMutualDateLimit(horizonMonths);

  if (dates.some((date) => date > limitKey)) {
    return `Mutual ${label} cannot be scheduled more than ${horizonMonths} month${
      horizonMonths === 1 ? "" : "s"
    } ahead (through ${limitKey}).`;
  }

  return null;
}

/** Resolves what kind of worked shift a schedule has on each requested date. */
function getWorkedShiftKindsForDates(
  schedule: Parameters<typeof shiftForDate>[0],
  dates: string[],
) {
  return dates.map((date) => shiftForDate(schedule, date));
}

/** Creates a new open mutual swap posting for a selected worker and date set. */
export async function createMutualPostingForSession(session: AppSession | null, input: CreateMutualPostingInput) {
  if (!session) {
    return {
      ok: false,
      message: "You do not have permission to create mutual postings.",
    };
  }

  if (session.role === "worker" && session.employeeId !== input.employeeId) {
    return {
      ok: false,
      message: "Only admins or leaders can post mutuals on behalf of other workers.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Mutual postings are unavailable.",
    };
  }

  const dates = uniqueSortedDates(input.dates);

  if (dates.length === 0) {
    return {
      ok: false,
      message: "Select at least one shift date to post.",
    };
  }

  const mutualSettings = await readMutualSettings(session);

  if (mutualSettings.maxShiftsPerPosting !== null && dates.length > mutualSettings.maxShiftsPerPosting) {
    return {
      ok: false,
      message: `Mutual postings are limited to ${mutualSettings.maxShiftsPerPosting} shift${
        mutualSettings.maxShiftsPerPosting === 1 ? "" : "s"
      }.`,
    };
  }

  const mutualDateWindowError = getMutualHorizonError(dates, mutualSettings.postingHorizonMonths, "postings");

  if (mutualDateWindowError) {
    return {
      ok: false,
      message: mutualDateWindowError,
    };
  }

  const month = dates[0].slice(0, 7);

  const snapshot = await getScheduleReferenceSnapshot(month, session, {
    includeEmployeeCompetencies: false,
    includeCompetencies: false,
    includeTimeCodes: false,
    includeSubSchedules: false,
  });
  const employeeMap = getEmployeeMap(snapshot.schedules);
  const employee = employeeMap[input.employeeId];
  const employeeSchedule = employee ? getScheduleById(snapshot, employee.scheduleId) : null;

  if (!employee || !employeeSchedule) {
    return {
      ok: false,
      message: "Could not find the selected employee for this mutual posting.",
    };
  }

  const shiftKinds = getWorkedShiftKindsForDates(employeeSchedule, dates);

  if (shiftKinds.some((shiftKind) => shiftKind === "OFF")) {
    return {
      ok: false,
      message: "Mutual postings can only include shifts the employee is scheduled to work.",
    };
  }

  const postingId = `mutual-post-${crypto.randomUUID()}`;
  const { error: postingError } = await supabase.from("mutual_shift_postings").insert({
    id: postingId,
    owner_employee_id: employee.id,
    owner_schedule_id: employee.scheduleId,
    status: "open",
    month_key: month,
    accepted_application_id: null,
    ...toDatabaseScope({
      companyId: employee.companyId ?? session.companyId ?? "",
      siteId: employee.siteId ?? session.siteId ?? "",
      businessAreaId: employee.businessAreaId ?? session.businessAreaId ?? "",
    }),
  });

  if (postingError) {
    return {
      ok: false,
      message: `Could not create mutual posting: ${postingError.message}`,
    };
  }

  const { error: datesError } = await supabase.from("mutual_shift_posting_dates").insert(
    dates.map((date, index) => ({
      posting_id: postingId,
      swap_date: date,
      shift_kind: shiftKinds[index],
      ...toDatabaseScope({
        companyId: employee.companyId ?? session.companyId ?? "",
        siteId: employee.siteId ?? session.siteId ?? "",
        businessAreaId: employee.businessAreaId ?? session.businessAreaId ?? "",
      }),
    })),
  );

  if (datesError) {
    await supabase.from("mutual_shift_postings").delete().eq("id", postingId);
    return {
      ok: false,
      message: `Could not save mutual posting dates: ${datesError.message}`,
    };
  }

  revalidatePath("/mutuals");
  revalidatePath("/mutals");

  return {
    ok: true,
    message: `${employee.name} posted ${dates.length} shift${dates.length === 1 ? "" : "s"} to mutuals.`,
  };
}

type MutualPostingRecord = {
  id: string;
  owner_employee_id: string;
  owner_schedule_id: string;
  status: string;
  accepted_application_id: string | null;
  owner_leader_approved_at?: string | null;
  owner_leader_approved_by_name?: string | null;
  applicant_leader_approved_at?: string | null;
  applicant_leader_approved_by_name?: string | null;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type MutualApplicationRecord = {
  id: string;
  status: string;
  applicant_employee_id: string;
  applicant_schedule_id: string;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

async function getEffectiveLeaderScheduleId(
  session: AppSession,
) {
  if (session.scheduleId) {
    return session.scheduleId;
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return null;
  }

  let employeeId = session.employeeId;

  if (!employeeId) {
    const profileResult = await supabase
      .from("profiles")
      .select("employee_id")
      .eq("email", session.email)
      .maybeSingle();

    employeeId = (profileResult.data as { employee_id?: string | null } | null)?.employee_id ?? null;
  }

  if (!employeeId) {
    return null;
  }

  const employeeResult = await supabase
    .from("employees")
    .select("schedule_id")
    .eq("id", employeeId)
    .maybeSingle();

  return (employeeResult.data as { schedule_id?: string | null } | null)?.schedule_id ?? null;
}

async function canApproveMutualForSchedule(
  session: AppSession,
  scheduleId: string,
) {
  if (session.role === "admin") {
    return true;
  }

  if (session.role !== "leader") {
    return false;
  }

  const effectiveScheduleId = await getEffectiveLeaderScheduleId(session);
  return effectiveScheduleId === scheduleId;
}

async function applyAcceptedMutualToSchedule({
  supabase,
  session,
  posting,
  application,
}: {
  supabase: SupabaseAdminClient;
  session: AppSession;
  posting: MutualPostingRecord;
  application: MutualApplicationRecord;
}) {
  const mutualTimeCodeResult = await supabase
    .from("time_codes")
    .select("id")
    .eq("code", "M")
    .maybeSingle();
  const mutualTimeCodeId = (mutualTimeCodeResult.data as { id: string } | null)?.id ?? null;

  if (mutualTimeCodeResult.error || !mutualTimeCodeId) {
    return {
      ok: false,
      message: 'Time code "M" was not found. Add it before approving mutuals.',
    };
  }

  const [postingDatesResult, applicationDatesResult] = await Promise.all([
    supabase
      .from("mutual_shift_posting_dates")
      .select("swap_date, shift_kind")
      .eq("posting_id", posting.id)
      .order("swap_date"),
    supabase
      .from("mutual_shift_application_dates")
      .select("swap_date, shift_kind")
      .eq("application_id", application.id)
      .order("swap_date"),
  ]);

  const postingDates = ((postingDatesResult.data as Array<{
    swap_date: string;
    shift_kind: ShiftKind;
  }> | null) ?? []);
  const applicationDates = ((applicationDatesResult.data as Array<{
    swap_date: string;
    shift_kind: ShiftKind;
  }> | null) ?? []);

  if (postingDatesResult.error || postingDates.length === 0) {
    return {
      ok: false,
      message: "Could not load the original mutual dates.",
    };
  }

  if (applicationDatesResult.error || applicationDates.length === 0) {
    return {
      ok: false,
      message: "Could not load the offered mutual dates.",
    };
  }

  const scheduleScopesResult = await supabase
    .from("schedules")
    .select("id, company_id, site_id, business_area_id")
    .in("id", [posting.owner_schedule_id, application.applicant_schedule_id]);

  if (scheduleScopesResult.error) {
    return {
      ok: false,
      message: `Could not resolve mutual schedule scope: ${scheduleScopesResult.error.message}`,
    };
  }

  const scheduleScopes = new Map(
    (((scheduleScopesResult.data as Array<{ id: string } & ScopedDatabaseRow> | null) ?? [])).map((row) => [
      row.id,
      scopeFromRow(row),
    ]),
  );

  const allMutualDates = Array.from(
    new Set([...postingDates.map((row) => row.swap_date), ...applicationDates.map((row) => row.swap_date)]),
  );
  const existingAssignmentsResult = await supabase
    .from("schedule_assignments")
    .select("employee_id, schedule_id, assignment_date, competency_id, time_code_id, company_id, site_id, business_area_id")
    .in("employee_id", [posting.owner_employee_id, application.applicant_employee_id])
    .in("assignment_date", allMutualDates);

  if (existingAssignmentsResult.error) {
    return {
      ok: false,
      message: `Could not prepare mutual schedule updates: ${existingAssignmentsResult.error.message}`,
    };
  }

  const existingAssignments = new Map(
    (((existingAssignmentsResult.data as Array<{
      employee_id: string;
      schedule_id: string | null;
      assignment_date: string;
      competency_id: string | null;
      time_code_id: string | null;
    }> | null) ?? []))
      .filter((row) => Boolean(row.schedule_id))
      .map((row) => [createAssignmentKey(row.schedule_id ?? "", row.employee_id, row.assignment_date), row]),
  );

  const mutualMonths = Array.from(new Set(allMutualDates.map((date) => date.slice(0, 7))));
  const coverageSnapshots = await Promise.all(
    mutualMonths.map((month) =>
      getScheduleReferenceSnapshot(month, session, {
        includeEmployeeCompetencies: true,
        includeCompetencies: true,
        includeTimeCodes: false,
        includeSubSchedules: false,
        includeAssignments: true,
        includeOvertimeClaims: true,
        assignmentWindow: "month",
      }),
    ),
  );
  const coverageSchedules = new Map(
    coverageSnapshots.flatMap((snapshot) => snapshot.schedules).map((schedule) => [schedule.id, schedule]),
  );
  const coverageEmployees = getEmployeeMap(Array.from(coverageSchedules.values()));
  const coverageCompetencies = Array.from(
    new Map(
      coverageSnapshots
        .flatMap((snapshot) => snapshot.competencies)
        .map((competency) => [competency.id, competency]),
    ).values(),
  );
  const coverageAssignments = Array.from(
    new Map(
      coverageSnapshots
        .flatMap((snapshot) => snapshot.assignments)
        .map((assignment) => [
          createAssignmentKey(assignment.scheduleId, assignment.employeeId, assignment.date),
          assignment,
        ]),
    ).values(),
  );
  const coverageOvertimeClaims = Array.from(
    new Map(
      coverageSnapshots
        .flatMap((snapshot) => snapshot.overtimeClaims)
        .map((claim) => [claim.id, claim]),
    ).values(),
  );
  const pendingFillCounts = new Map<string, number>();

  const mutualRows: MutualAssignmentRow[] = buildAcceptedMutualAssignmentRows({
    postingId: posting.id,
    mutualTimeCodeId,
    originalWorkerId: posting.owner_employee_id,
    originalWorkerScheduleId: posting.owner_schedule_id,
    originalDates: postingDates.map((row) => ({ date: row.swap_date, shiftKind: row.shift_kind })),
    applicantEmployeeId: application.applicant_employee_id,
    applicantScheduleId: application.applicant_schedule_id,
    applicantDates: applicationDates.map((row) => ({ date: row.swap_date, shiftKind: row.shift_kind })),
    existingAssignments,
  }).map((row) => {
    const parsed = parseMutualAssignmentNote(row.notes);
    const targetScope = parsed.targetScheduleId ? scheduleScopes.get(parsed.targetScheduleId) : null;

    return {
      ...row,
      ...toDatabaseScope(targetScope ?? scopeFromRow(posting)),
    };
  });

  for (const row of mutualRows) {
    const employee = coverageEmployees[row.employee_id];

    if (!employee || employee.scheduleId === row.schedule_id) {
      continue;
    }

    const schedule = coverageSchedules.get(row.schedule_id);

    if (!schedule) {
      continue;
    }

    const competencyId = findBestMutualCoverageCompetency({
      schedule,
      employeeCompetencyIds: employee.competencyIds,
      date: row.assignment_date,
      competencies: coverageCompetencies,
      assignments: coverageAssignments,
      overtimeClaims: coverageOvertimeClaims,
      pendingFillCounts,
    });

    if (!competencyId) {
      continue;
    }

    row.competency_id = competencyId;
    row.time_code_id = null;
    const fillKey = `${row.schedule_id}:${row.assignment_date}:${competencyId}`;
    pendingFillCounts.set(fillKey, (pendingFillCounts.get(fillKey) ?? 0) + 1);
  }

  const { error: mutualRowsError } = await supabase.from("schedule_assignments").upsert(mutualRows, {
    onConflict: "schedule_id,employee_id,assignment_date",
  });

  if (mutualRowsError) {
    return {
      ok: false,
      message: `Could not apply approved mutual to the schedule: ${mutualRowsError.message}`,
    };
  }

  const forcedRanges = Object.values(
    mutualRows
      .reduce<Record<string, { scheduleId: string; dates: string[] }>>((map, row) => {
        map[row.schedule_id] ??= {
          scheduleId: row.schedule_id,
          dates: [],
        };
        map[row.schedule_id].dates.push(row.assignment_date);
        return map;
      }, {}),
  ).map((range) => {
    const dates = range.dates.sort();

    return {
      scheduleId: range.scheduleId,
      startDate: dates[0],
      endDate: dates[dates.length - 1],
    };
  });
  const cleanupResult = await removeStaleOvertimeClaims(supabase, mutualMonths, session, forcedRanges);

  if (!cleanupResult.ok) {
    return {
      ok: false,
      message: `Mutual rows were applied, but overtime cleanup failed: ${cleanupResult.message}`,
    };
  }

  return {
    ok: true,
    removedOvertimeClaims: cleanupResult.removedClaims,
    message: "Mutual schedule rows applied.",
  };
}

/** Submits an application against an existing mutual posting. */
export async function applyToMutualPostingForSession(session: AppSession | null, input: ApplyToMutualPostingInput) {
  if (!session) {
    return {
      ok: false,
      message: "You do not have permission to apply to mutual postings.",
    };
  }

  if (session.role === "worker" && session.employeeId !== input.employeeId) {
    return {
      ok: false,
      message: "Workers can only apply using their own shifts.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Mutual applications are unavailable.",
    };
  }

  const postingResult = await supabase
    .from("mutual_shift_postings")
    .select("id, owner_employee_id, owner_schedule_id, status, month_key, company_id, site_id, business_area_id")
    .eq("id", input.postingId)
    .maybeSingle();

  const posting = postingResult.data as {
    id: string;
    owner_employee_id: string;
    owner_schedule_id: string;
    status: string;
    month_key: string;
    company_id: string;
    site_id: string;
    business_area_id: string;
  } | null;

  if (postingResult.error || !posting) {
    return {
      ok: false,
      message: "Could not find that mutual posting.",
    };
  }

  if (!canAccessScope(session, scopeFromRow(posting))) {
    return {
      ok: false,
      message: "You do not have permission to access that mutual posting.",
    };
  }

  if (posting.status !== "open") {
    return {
      ok: false,
      message: "That mutual posting is no longer open.",
    };
  }

  if (posting.owner_employee_id === input.employeeId) {
    return {
      ok: false,
      message: "You cannot apply to your own mutual posting.",
    };
  }

  const postingDatesResult = await supabase
    .from("mutual_shift_posting_dates")
    .select("swap_date, shift_kind")
    .eq("posting_id", input.postingId)
    .order("swap_date");

  const postingDates = ((postingDatesResult.data as Array<{ swap_date: string; shift_kind: ShiftKind }> | null) ?? []);
  const requestedDates = postingDates.map((row) => row.swap_date);
  const dates = uniqueSortedDates(input.dates);

  if (dates.length === 0 || dates.length !== requestedDates.length) {
    return {
      ok: false,
      message: "Your application must offer the same number of shifts as the original posting.",
    };
  }

  const mutualSettings = await readMutualSettings(session);
  const mutualDateWindowError = getMutualHorizonError(
    dates,
    mutualSettings.postingHorizonMonths,
    "applications",
  );

  if (mutualDateWindowError) {
    return {
      ok: false,
      message: mutualDateWindowError,
    };
  }

  const snapshot = await getScheduleReferenceSnapshot(posting.month_key, session, {
    includeEmployeeCompetencies: false,
    includeCompetencies: false,
    includeTimeCodes: false,
    includeSubSchedules: false,
  });
  const employeeMap = getEmployeeMap(snapshot.schedules);
  const employee = employeeMap[input.employeeId];
  const employeeSchedule = employee ? getScheduleById(snapshot, employee.scheduleId) : null;

  if (!employee || !employeeSchedule) {
    return {
      ok: false,
      message: "Could not find the selected employee for this mutual application.",
    };
  }

  if (employee.scheduleId === posting.owner_schedule_id) {
    return {
      ok: false,
      message: "Mutuals can only be offered between different shifts.",
    };
  }

  const offeredShiftKinds = getWorkedShiftKindsForDates(employeeSchedule, dates);

  if (offeredShiftKinds.some((shiftKind) => shiftKind === "OFF")) {
    return {
      ok: false,
      message: "Mutual applications can only offer shifts the employee is scheduled to work.",
    };
  }

  const applicationId = `mutual-app-${crypto.randomUUID()}`;
  const { error: applicationError } = await supabase.from("mutual_shift_applications").insert({
    id: applicationId,
    posting_id: input.postingId,
    applicant_employee_id: employee.id,
    applicant_schedule_id: employee.scheduleId,
    status: "open",
    ...toDatabaseScope({
      companyId: employee.companyId ?? session.companyId ?? "",
      siteId: employee.siteId ?? session.siteId ?? "",
      businessAreaId: employee.businessAreaId ?? session.businessAreaId ?? "",
    }),
  });

  if (applicationError) {
    return {
      ok: false,
      message: `Could not create mutual application: ${applicationError.message}`,
    };
  }

  const { error: datesError } = await supabase.from("mutual_shift_application_dates").insert(
    dates.map((date, index) => ({
      application_id: applicationId,
      swap_date: date,
      shift_kind: offeredShiftKinds[index],
      ...toDatabaseScope({
        companyId: employee.companyId ?? session.companyId ?? "",
        siteId: employee.siteId ?? session.siteId ?? "",
        businessAreaId: employee.businessAreaId ?? session.businessAreaId ?? "",
      }),
    })),
  );

  if (datesError) {
    await supabase.from("mutual_shift_applications").delete().eq("id", applicationId);
    return {
      ok: false,
      message: `Could not save mutual application dates: ${datesError.message}`,
    };
  }

  revalidatePath("/mutuals");
  revalidatePath("/mutals");

  return {
    ok: true,
    message: `${employee.name} applied to that mutual posting.`,
  };
}

/**
 * Accepts one mutual application and marks it as the chosen offer.
 *
 * This step is intentionally not the point where schedule rows are written.
 * The posting first moves into `pending_leader_approval`, then each shift's
 * leader approves their side, and only the second approval makes the mutual
 * live on the schedule.
 */
export async function acceptMutualApplicationForSession(session: AppSession | null, input: AcceptMutualApplicationInput) {
  if (!session) {
    return {
      ok: false,
      message: "You do not have permission to accept mutual applications.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Mutual applications are unavailable.",
    };
  }

  const postingResult = await supabase
    .from("mutual_shift_postings")
    .select("id, owner_employee_id, owner_schedule_id, status, company_id, site_id, business_area_id")
    .eq("id", input.postingId)
    .maybeSingle();

  const posting = postingResult.data as {
    id: string;
    owner_employee_id: string;
    owner_schedule_id: string;
    status: string;
    accepted_application_id: string | null;
    company_id: string;
    site_id: string;
    business_area_id: string;
  } | null;

  if (postingResult.error || !posting) {
    return {
      ok: false,
      message: "Could not find that mutual posting.",
    };
  }

  if (!canAccessScope(session, scopeFromRow(posting))) {
    return {
      ok: false,
      message: "You do not have permission to access that mutual posting.",
    };
  }

  if (session.role !== "admin" && posting.owner_employee_id !== session.employeeId) {
    return {
      ok: false,
      message: "Only the original worker or an admin can accept a mutual application.",
    };
  }

  if (posting.status !== "open") {
    return {
      ok: false,
      message: "That mutual posting is no longer open.",
    };
  }

  const applicationResult = await supabase
    .from("mutual_shift_applications")
    .select("id, status, applicant_employee_id, applicant_schedule_id, company_id, site_id, business_area_id")
    .eq("id", input.applicationId)
    .eq("posting_id", input.postingId)
    .maybeSingle();

  const application = applicationResult.data as {
    id: string;
    status: string;
    applicant_employee_id: string;
    applicant_schedule_id: string;
    company_id: string;
    site_id: string;
    business_area_id: string;
  } | null;

  if (applicationResult.error || !application || application.status !== "open") {
    return {
      ok: false,
      message: "Could not find that mutual application.",
    };
  }

  if (!canAccessScope(session, scopeFromRow(application))) {
    return {
      ok: false,
      message: "You do not have permission to access that mutual application.",
    };
  }

  if (application.applicant_schedule_id === posting.owner_schedule_id) {
    return {
      ok: false,
      message: "Mutuals must be between employees on different shifts.",
    };
  }

  const acceptSettings = await readMutualSettings(session);

  /**
   * With leader approval switched off the posting goes straight to `accepted`,
   * so the schedule rows that `approveMutualPosting` would have written have to
   * be written here instead. Applying before the status update keeps a failure
   * from leaving an accepted posting with no swap on the schedule.
   */
  if (!acceptSettings.requireLeaderApproval) {
    const applyResult = await applyAcceptedMutualToSchedule({
      supabase,
      session,
      posting,
      application,
    });

    if (!applyResult.ok) {
      return applyResult;
    }
  }

  const { error: postingError } = await supabase
    .from("mutual_shift_postings")
    .update({
      status: acceptSettings.requireLeaderApproval ? "pending_leader_approval" : "accepted",
      accepted_application_id: input.applicationId,
      owner_leader_approved_at: null,
      owner_leader_approved_by_employee_id: null,
      owner_leader_approved_by_name: null,
      applicant_leader_approved_at: null,
      applicant_leader_approved_by_employee_id: null,
      applicant_leader_approved_by_name: null,
    })
    .eq("id", input.postingId);

  if (postingError) {
    return {
      ok: false,
      message: `Could not accept mutual application: ${postingError.message}`,
    };
  }

  await supabase
    .from("mutual_shift_applications")
    .update({ status: "accepted" })
    .eq("id", input.applicationId);

  await supabase
    .from("mutual_shift_applications")
    .update({ status: "rejected" })
    .eq("posting_id", input.postingId)
    .eq("status", "open")
    .neq("id", input.applicationId);

  if (acceptSettings.requireLeaderApproval) {
    const [namesResult, schedulesResult, datesResult] = await Promise.all([
      supabase
        .from("employees")
        .select("id, first_name, last_name")
        .in("id", [posting.owner_employee_id, application.applicant_employee_id]),
      supabase
        .from("schedules")
        .select("id, name")
        .in("id", [posting.owner_schedule_id, application.applicant_schedule_id]),
      supabase.from("mutual_shift_posting_dates").select("swap_date").eq("posting_id", input.postingId),
    ]);

    const nameById = new Map(
      ((namesResult.data as Array<{ id: string; first_name: string | null; last_name: string | null }> | null) ?? [])
        .map((row) => [row.id, [row.first_name, row.last_name].filter(Boolean).join(" ") || "A worker"] as const),
    );
    const scheduleNameById = new Map(
      ((schedulesResult.data as Array<{ id: string; name: string }> | null) ?? []).map((row) => [row.id, row.name]),
    );
    const dates = ((datesResult.data as Array<{ swap_date: string }> | null) ?? [])
      .map((row) => row.swap_date)
      .sort();

    await createMutualApprovalNotifications(supabase, {
      postingId: input.postingId,
      ownerName: nameById.get(posting.owner_employee_id) ?? "A worker",
      applicantName: nameById.get(application.applicant_employee_id) ?? "A worker",
      dates,
      month: dates[0]?.slice(0, 7) ?? getCurrentDateKey(BUSINESS_TIME_ZONE).slice(0, 7),
      scope: scopeFromRow(posting),
      sides: [
        {
          side: "owner",
          scheduleId: posting.owner_schedule_id,
          scheduleName: scheduleNameById.get(posting.owner_schedule_id) ?? posting.owner_schedule_id,
        },
        {
          side: "applicant",
          scheduleId: application.applicant_schedule_id,
          scheduleName: scheduleNameById.get(application.applicant_schedule_id) ?? application.applicant_schedule_id,
        },
      ],
    });
  }

  revalidatePath("/mutuals");
  revalidatePath("/mutals");

  if (!acceptSettings.requireLeaderApproval) {
    revalidatePath("/schedule");
    revalidatePath("/schedule/print");
    revalidatePath("/metrics");
    revalidatePath("/overtime");
  }

  return {
    ok: true,
    message: acceptSettings.requireLeaderApproval
      ? "Mutual application accepted. Waiting on both shift leaders."
      : "Mutual application accepted and applied to the schedule.",
  };
}

/** Records one side's leader approval and only makes the mutual live after both approvals exist. */
export async function approveMutualPostingForSession(session: AppSession | null, input: ApproveMutualPostingInput) {
  if (!session || (session.role !== "admin" && session.role !== "leader")) {
    return {
      ok: false,
      message: "Only admins or leaders can approve mutuals.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Mutual approvals are unavailable.",
    };
  }

  const postingResult = await supabase
    .from("mutual_shift_postings")
    .select("id, owner_employee_id, owner_schedule_id, status, accepted_application_id, owner_leader_approved_at, owner_leader_approved_by_name, applicant_leader_approved_at, applicant_leader_approved_by_name, company_id, site_id, business_area_id")
    .eq("id", input.postingId)
    .maybeSingle();

  const posting = postingResult.data as MutualPostingRecord | null;

  if (postingResult.error || !posting) {
    return {
      ok: false,
      message: "Could not find that mutual posting.",
    };
  }

  if (!canAccessScope(session, scopeFromRow(posting))) {
    return {
      ok: false,
      message: "You do not have permission to access that mutual.",
    };
  }

  if (posting.status === "accepted") {
    return {
      ok: false,
      message: "That mutual is already live.",
    };
  }

  if (posting.status !== "pending_leader_approval" || !posting.accepted_application_id) {
    return {
      ok: false,
      message: "That mutual is not waiting for leader approval.",
    };
  }

  const applicationResult = await supabase
    .from("mutual_shift_applications")
    .select("id, status, applicant_employee_id, applicant_schedule_id, company_id, site_id, business_area_id")
    .eq("id", posting.accepted_application_id)
    .eq("posting_id", input.postingId)
    .maybeSingle();

  const application = applicationResult.data as MutualApplicationRecord | null;

  if (applicationResult.error || !application || application.status !== "accepted") {
    return {
      ok: false,
      message: "Could not find the accepted mutual offer waiting for approval.",
    };
  }

  if (!canAccessScope(session, scopeFromRow(application))) {
    return {
      ok: false,
      message: "You do not have permission to access that mutual offer.",
    };
  }

  const sideScheduleId =
    input.side === "owner" ? posting.owner_schedule_id : application.applicant_schedule_id;

  if (!(await canApproveMutualForSchedule(session, sideScheduleId))) {
    return {
      ok: false,
      message: "You are not the leader for that shift.",
    };
  }

  const sideAlreadyApproved =
    input.side === "owner"
      ? Boolean(posting.owner_leader_approved_at)
      : Boolean(posting.applicant_leader_approved_at);

  if (sideAlreadyApproved) {
    return {
      ok: false,
      message: "That shift has already approved this mutual.",
    };
  }

  const sideUpdate =
    input.side === "owner"
      ? {
          owner_leader_approved_at: new Date().toISOString(),
          owner_leader_approved_by_employee_id: session.employeeId,
          owner_leader_approved_by_name: session.displayName,
        }
      : {
          applicant_leader_approved_at: new Date().toISOString(),
          applicant_leader_approved_by_employee_id: session.employeeId,
          applicant_leader_approved_by_name: session.displayName,
        };

  const bothApprovedAfterThisAction =
    input.side === "owner"
      ? Boolean(posting.applicant_leader_approved_at)
      : Boolean(posting.owner_leader_approved_at);
  let removedOvertimeClaims = 0;

  if (bothApprovedAfterThisAction) {
    const applyResult = await applyAcceptedMutualToSchedule({
      supabase,
      session,
      posting,
      application,
    });

    if (!applyResult.ok) {
      return applyResult;
    }

    removedOvertimeClaims = applyResult.removedOvertimeClaims ?? 0;
  }

  const { error: approvalError } = await supabase
    .from("mutual_shift_postings")
    .update({
      ...sideUpdate,
      ...(bothApprovedAfterThisAction ? { status: "accepted" } : {}),
    })
    .eq("id", input.postingId);

  if (approvalError) {
    return {
      ok: false,
      message: `Could not save mutual approval: ${approvalError.message}`,
    };
  }

  // Only this side is settled; the other crew is still owed its notice.
  await resolveMutualApprovalNotices(supabase, input.postingId, input.side);

  revalidatePath("/mutuals");
  revalidatePath("/mutals");

  if (bothApprovedAfterThisAction) {
    revalidatePath("/schedule");
    revalidatePath("/schedule/print");
    revalidatePath("/overtime");

    return {
      ok: true,
      message:
        removedOvertimeClaims > 0
          ? `Both leaders approved. The mutual is now live on the schedule, and ${removedOvertimeClaims} overtime claim${removedOvertimeClaims === 1 ? " was" : "s were"} removed.`
          : "Both leaders approved. The mutual is now live on the schedule.",
    };
  }

  return {
    ok: true,
    message: "Leader approval recorded. Waiting on the other shift leader.",
  };
}

/**
 * Lets a leader (of either shift) or an admin reject a mutual that is waiting
 * for leader approval, cancelling the workflow. The posting and its accepted
 * application both move to `rejected`.
 */
export async function rejectMutualPostingForSession(session: AppSession | null, input: RejectMutualPostingInput) {
  if (!session || (session.role !== "admin" && session.role !== "leader")) {
    return {
      ok: false,
      message: "Only admins or leaders can reject mutuals.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Mutual approvals are unavailable.",
    };
  }

  const postingResult = await supabase
    .from("mutual_shift_postings")
    .select("id, owner_employee_id, owner_schedule_id, status, accepted_application_id, company_id, site_id, business_area_id")
    .eq("id", input.postingId)
    .maybeSingle();

  const posting = postingResult.data as MutualPostingRecord | null;

  if (postingResult.error || !posting) {
    return {
      ok: false,
      message: "Could not find that mutual posting.",
    };
  }

  if (!canAccessScope(session, scopeFromRow(posting))) {
    return {
      ok: false,
      message: "You do not have permission to access that mutual.",
    };
  }

  if (posting.status !== "pending_leader_approval" || !posting.accepted_application_id) {
    return {
      ok: false,
      message: "That mutual is not waiting for leader approval.",
    };
  }

  const applicationResult = await supabase
    .from("mutual_shift_applications")
    .select("id, status, applicant_employee_id, applicant_schedule_id, company_id, site_id, business_area_id")
    .eq("id", posting.accepted_application_id)
    .eq("posting_id", input.postingId)
    .maybeSingle();

  const application = applicationResult.data as MutualApplicationRecord | null;

  if (applicationResult.error || !application) {
    return {
      ok: false,
      message: "Could not find the accepted mutual offer waiting for approval.",
    };
  }

  const canReject =
    (await canApproveMutualForSchedule(session, posting.owner_schedule_id)) ||
    (await canApproveMutualForSchedule(session, application.applicant_schedule_id));

  if (!canReject) {
    return {
      ok: false,
      message: "You are not a leader for either shift in this mutual.",
    };
  }

  const { error: rejectError } = await supabase
    .from("mutual_shift_postings")
    .update({ status: "rejected" })
    .eq("id", input.postingId);

  if (rejectError) {
    return {
      ok: false,
      message: `Could not reject mutual: ${rejectError.message}`,
    };
  }

  await supabase
    .from("mutual_shift_applications")
    .update({ status: "rejected" })
    .eq("id", application.id);

  await resolveMutualApprovalNotices(supabase, input.postingId);

  revalidatePath("/mutuals");
  revalidatePath("/mutals");

  return {
    ok: true,
    message: "Mutual rejected. The swap workflow has been cancelled.",
  };
}

/** Cancels an open mutual posting before any application has been accepted. */
export async function withdrawMutualPostingForSession(session: AppSession | null, input: WithdrawMutualPostingInput) {
  if (!session) {
    return {
      ok: false,
      message: "You do not have permission to withdraw mutual postings.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Mutual postings are unavailable.",
    };
  }

  const postingResult = await supabase
    .from("mutual_shift_postings")
    .select("id, owner_employee_id, status, company_id, site_id, business_area_id")
    .eq("id", input.postingId)
    .maybeSingle();

  const posting = postingResult.data as ({ id: string; owner_employee_id: string; status: string } & ScopedDatabaseRow) | null;

  if (postingResult.error || !posting) {
    return {
      ok: false,
      message: "Could not find that mutual posting.",
    };
  }

  if (!canAccessScope(session, scopeFromRow(posting))) {
    return {
      ok: false,
      message: "You do not have permission to access that mutual posting.",
    };
  }

  if (session.role === "worker" && posting.owner_employee_id !== session.employeeId) {
    return {
      ok: false,
      message: "Only the original worker can cancel this open mutual posting.",
    };
  }

  if (posting.status !== "open") {
    return {
      ok: false,
      message: "Only open mutual postings can be withdrawn.",
    };
  }

  const { error } = await supabase
    .from("mutual_shift_postings")
    .delete()
    .eq("id", input.postingId);

  if (error) {
    return {
      ok: false,
      message: `Could not cancel mutual posting: ${error.message}`,
    };
  }

  await resolveMutualApprovalNotices(supabase, input.postingId);

  revalidatePath("/mutuals");
  revalidatePath("/mutals");

  return {
    ok: true,
    message: "Mutual posting cancelled.",
  };
}

/** Removes one open mutual application while leaving the parent posting alive. */
export async function withdrawMutualApplicationForSession(session: AppSession | null, input: WithdrawMutualApplicationInput) {
  if (!session) {
    return {
      ok: false,
      message: "You do not have permission to withdraw mutual applications.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Mutual applications are unavailable.",
    };
  }

  const applicationResult = await supabase
    .from("mutual_shift_applications")
    .select("id, applicant_employee_id, status, company_id, site_id, business_area_id")
    .eq("id", input.applicationId)
    .eq("posting_id", input.postingId)
    .maybeSingle();

  const application = applicationResult.data as ({ id: string; applicant_employee_id: string; status: string } & ScopedDatabaseRow) | null;

  if (applicationResult.error || !application) {
    return {
      ok: false,
      message: "Could not find that mutual application.",
    };
  }

  if (!canAccessScope(session, scopeFromRow(application))) {
    return {
      ok: false,
      message: "You do not have permission to access that mutual application.",
    };
  }

  if (application.applicant_employee_id !== session.employeeId) {
    return {
      ok: false,
      message: "Only the applicant can withdraw this offer.",
    };
  }

  if (application.status !== "open") {
    return {
      ok: false,
      message: "Only open applications can be withdrawn.",
    };
  }

  const { error } = await supabase
    .from("mutual_shift_applications")
    .delete()
    .eq("id", input.applicationId);

  if (error) {
    return {
      ok: false,
      message: `Could not delete mutual offer: ${error.message}`,
    };
  }

  revalidatePath("/mutuals");
  revalidatePath("/mutals");

  return {
    ok: true,
    message: "Mutual offer deleted.",
  };
}
