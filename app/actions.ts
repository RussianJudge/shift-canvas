"use server";

import { createHash, randomBytes } from "node:crypto";
import { revalidatePath } from "next/cache";
import { measureLoader } from "@/lib/server-performance";

import type {
  AppRole,
  Employee,
  ApplyToMutualPostingInput,
  ApproveMutualPostingInput,
  RejectMutualPostingInput,
  CancelAcceptedMutualInput,
  CancelTemporaryLoanInput,
  ClaimOvertimePostingInput,
  CreateManualOvertimePostingInput,
  CreateMutualPostingInput,
  CreateTemporaryLoanInput,
  DeleteSubScheduleInput,
  DeleteManualOvertimePostingInput,
  AcceptMutualApplicationInput,
  ReleaseOvertimePostingInput,
  SaveAssignmentsInput,
  SaveCompetenciesInput,
  SaveScheduleEmployeeOrderInput,
  SavePersonnelInput,
  SaveScheduleCompetenciesInput,
  SaveSchedulesInput,
    SaveSubScheduleAssignmentsInput,
    SaveMutualSettingsInput,
    SaveSubScheduleCompetenciesInput,
    SaveSubScheduleMembersInput,
    SaveSubSchedulesInput,
  SaveTimeCodesInput,
  SetScheduleCompletionInput,
  ShiftKind,
  WithdrawMutualApplicationInput,
  WithdrawMutualPostingInput,
} from "@/lib/types";
import {
  getFutureOvertimeClaimsForEmployee,
  getNotificationEmailSettings,
  getScheduleReferenceSnapshot,
  getTemporaryLoanSchedules,
  readNotificationEmailOverrides,
} from "@/lib/data";
import {
  isPlausibleEmail,
  isTokenExpired,
  normalizeNotificationEmail,
} from "@/lib/notification-email-address";
import {
  getPublicAppUrl,
  sendNotificationAddressConfirmationEmail,
} from "@/lib/email";
import { parseOvertimeAssignmentNote } from "@/lib/overtime";
import {
  claimOvertimeForSession,
  releaseOvertimeForSession,
  restoreSwappedAssignmentsForClaims,
  clearClaimantAssignmentsForClaims,
} from "@/lib/overtime-actions";
import { canAccessScope, getSessionScope, scopeFromRow, toDatabaseScope, type ActionScope, type ScopedDatabaseRow } from "@/lib/action-scope";
import { EMAILED_NOTIFICATION_TYPES } from "@/lib/notifications";
import { parseMutualAssignmentNote, type MutualAssignmentRow } from "@/lib/mutuals";
import {
  createMutualPostingForSession,
  applyToMutualPostingForSession,
  acceptMutualApplicationForSession,
  approveMutualPostingForSession,
  rejectMutualPostingForSession,
  withdrawMutualPostingForSession,
  withdrawMutualApplicationForSession,
} from "@/lib/mutual-actions";
import {
  BUSINESS_TIME_ZONE,
  createOvertimePostingNotifications,
  createOvertimeRemovedNotifications,
  isMutualGeneratedAssignment,
  isOvertimeGeneratedAssignment,
  removeStaleOvertimeClaims,
  resolveManualPostingNotices,
  resolveMutualApprovalNotices,
  scheduleShortfallNotifications,
  type RemovedOvertimeClaimNotification,
} from "@/lib/schedule-effects";
import {
  buildTemporaryLoanAssignmentRows,
  parseTemporaryLoanAssignmentNote,
  type TemporaryLoanAssignmentRow,
} from "@/lib/temporary-loans";
import {
  createAssignmentKey,
  createSetRangeKey,
  getEmployeeMap,
  getCurrentDateKey,
  getMonthKeysForDateRange,
  getScheduleById,
  shiftForDate,
  uniqueSortedDates,
} from "@/lib/scheduling";
import { getAppSession } from "@/lib/auth";
import { getSupabaseAdminClient } from "@/lib/supabase";
type SupabaseAdminClient = NonNullable<ReturnType<typeof getSupabaseAdminClient>>;
type TemporaryLoanNotification = {
  employeeId: string;
  title: string;
  body: string;
  month: string;
  scope: ActionScope;
};

/**
 * Main server action layer for the app.
 *
 * This file owns every persisted edit path:
 * - schedule cell updates
 * - completed-set toggles
 * - overtime claim / release
 * - admin maintenance screens
 * - shared shift display ordering
 *
 * The actions deliberately centralize validation and side effects so the client
 * components can stay focused on interaction state.
 */
/** Small normalization helper used by many validation checks in this file. */
function isBlank(value: string) {
  return value.trim().length === 0;
}

/** Reusable shift-pattern validation shared by schedule editing actions. */
function hasValidShiftPattern(dayShiftDays: number, nightShiftDays: number, offDays: number) {
  return [dayShiftDays, nightShiftDays, offDays].every((value) => Number.isInteger(value) && value >= 0) &&
    dayShiftDays + nightShiftDays + offDays > 0;
}

function getCurrentUtcDateKey() {
  return new Date().toISOString().slice(0, 10);
}

function getCurrentUtcYearKey() {
  return new Date().toISOString().slice(0, 4);
}

function getCurrentUtcYearEndDateKey() {
  return `${getCurrentUtcYearKey()}-12-31`;
}

function isTemporaryLoanAssignment(notes: string | null | undefined) {
  return Boolean(parseTemporaryLoanAssignmentNote(notes).loanId);
}

function createNotificationId() {
  return `notification-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Takes someone off the schedule before they are removed from the roster.
 *
 * Every table keyed on an employee cascades, so deleting the row alone would
 * clear their shifts — but silently, and without the cleanup that normally
 * follows a post falling vacant. The coverage they were counted in would stay
 * stale and the overtime their absence opens would never be offered to anyone.
 *
 * Returns the months touched, so the caller can run that cleanup once the
 * roster row is gone.
 */
async function clearEmployeeScheduleWork(supabase: SupabaseAdminClient, employeeIds: string[]) {
  if (employeeIds.length === 0) {
    return { ok: true as const, months: [] as string[] };
  }

  const assignmentsResult = await supabase
    .from("schedule_assignments")
    .select("assignment_date")
    .in("employee_id", employeeIds);

  if (assignmentsResult.error) {
    return { ok: false as const, message: assignmentsResult.error.message, months: [] as string[] };
  }

  const months = Array.from(
    new Set(
      ((assignmentsResult.data as Array<{ assignment_date: string }> | null) ?? []).map((row) =>
        row.assignment_date.slice(0, 7),
      ),
    ),
  );

  for (const table of ["schedule_assignments", "sub_schedule_assignments", "sub_schedule_members"]) {
    const { error } = await supabase.from(table).delete().in("employee_id", employeeIds);

    if (error) {
      return { ok: false as const, message: error.message, months };
    }
  }

  return { ok: true as const, months };
}

async function createTemporaryLoanNotifications(
  supabase: SupabaseAdminClient,
  notifications: TemporaryLoanNotification[],
) {
  if (notifications.length === 0) {
    return { ok: true as const };
  }

  const rows = notifications.map((notification) => ({
    id: createNotificationId(),
    recipient_employee_id: notification.employeeId,
    type: "schedule_loan",
    title: notification.title,
    body: notification.body,
    href: `/schedule?month=${notification.month}`,
    ...toDatabaseScope(notification.scope),
  }));

  const { error } = await supabase.from("notifications").insert(rows);

  if (error) {
    return {
      ok: false as const,
      message: `Could not create temporary loan notification: ${error.message}`,
    };
  }

  return { ok: true as const };
}

type RemovedEmployeeCompetencyCleanup = {
  employeeId: string;
  removedCompetencyIds: string[];
};

async function cleanupRemovedEmployeeCompetencyWork(
  supabase: SupabaseAdminClient,
  removals: RemovedEmployeeCompetencyCleanup[],
) {
  const effectiveRemovals = removals
    .map((removal) => ({
      employeeId: removal.employeeId,
      removedCompetencyIds: Array.from(new Set(removal.removedCompetencyIds.filter(Boolean))),
    }))
    .filter((removal) => removal.removedCompetencyIds.length > 0);

  if (effectiveRemovals.length === 0) {
    return {
      ok: true as const,
      removedAssignments: 0,
      removedSubScheduleAssignments: 0,
      removedClaims: 0,
      touchedMonths: [] as string[],
    };
  }

  const removedCompetencyIdsByEmployee = new Map(
    effectiveRemovals.map((removal) => [removal.employeeId, new Set(removal.removedCompetencyIds)]),
  );
  const employeeIds = effectiveRemovals.map((removal) => removal.employeeId);
  const allRemovedCompetencyIds = Array.from(
    new Set(effectiveRemovals.flatMap((removal) => removal.removedCompetencyIds)),
  );
  const touchedMonths = new Set<string>();
  let removedAssignments = 0;
  let removedSubScheduleAssignments = 0;
  let removedClaims = 0;

  const claimsResult = await supabase
    .from("overtime_claims")
    .select("id, schedule_id, sub_schedule_id, employee_id, competency_id, time_code_id, assignment_date, company_id, site_id, business_area_id")
    .in("employee_id", employeeIds)
    .in("competency_id", allRemovedCompetencyIds);

  if (claimsResult.error) {
    return {
      ok: false as const,
      message: `Could not load overtime claims for removed competencies: ${claimsResult.error.message}`,
      removedAssignments,
      removedSubScheduleAssignments,
      removedClaims,
      touchedMonths: Array.from(touchedMonths),
    };
  }

  const claimsToRemove = ((claimsResult.data as Array<{
    id: string;
    schedule_id: string | null;
    sub_schedule_id: string | null;
    employee_id: string;
    competency_id: string | null;
    time_code_id: string | null;
    assignment_date: string;
    company_id: string;
    site_id: string;
    business_area_id: string;
  }> | null) ?? []).filter((claim) =>
    Boolean(claim.competency_id && removedCompetencyIdsByEmployee.get(claim.employee_id)?.has(claim.competency_id)),
  );

  for (const claim of claimsToRemove) {
    touchedMonths.add(claim.assignment_date.slice(0, 7));
  }

  const mainScheduleClaimsToRemove = claimsToRemove.filter(
    (claim): claim is (typeof claimsToRemove)[number] & { schedule_id: string; competency_id: string } =>
      Boolean(claim.schedule_id && claim.competency_id),
  );
  const subScheduleClaimsToRemove = claimsToRemove.filter(
    (claim): claim is (typeof claimsToRemove)[number] & { sub_schedule_id: string; competency_id: string } =>
      Boolean(claim.sub_schedule_id && claim.competency_id),
  );

  const restoreResult = await restoreSwappedAssignmentsForClaims(
    supabase,
    mainScheduleClaimsToRemove.map((claim) => ({
      scheduleId: claim.schedule_id,
      employeeId: claim.employee_id,
      competencyId: claim.competency_id,
      date: claim.assignment_date,
    })),
  );

  if (!restoreResult.ok) {
    return {
      ok: false as const,
      message: restoreResult.message,
      removedAssignments,
      removedSubScheduleAssignments,
      removedClaims,
      touchedMonths: Array.from(touchedMonths),
    };
  }

  if (claimsToRemove.length > 0) {
    const claimDeleteResult = await supabase
      .from("overtime_claims")
      .delete()
      .in("id", claimsToRemove.map((claim) => claim.id));

    if (claimDeleteResult.error) {
      return {
        ok: false as const,
        message: `Could not remove overtime claims for removed competencies: ${claimDeleteResult.error.message}`,
        removedAssignments,
        removedSubScheduleAssignments,
        removedClaims,
        touchedMonths: Array.from(touchedMonths),
      };
    }

    // Only once the claims are actually gone: telling someone their overtime
    // was released and then leaving it in place is the worse order.
    const notificationRows = claimsToRemove.map<RemovedOvertimeClaimNotification>((claim) => ({
      claimId: claim.id,
      employeeId: claim.employee_id,
      scheduleName: "Your",
      assignmentLabel: "posting",
      date: claim.assignment_date,
      scope: {
        companyId: claim.company_id,
        siteId: claim.site_id,
        businessAreaId: claim.business_area_id,
      },
    }));
    const notificationResult = await createOvertimeRemovedNotifications(supabase, notificationRows);

    if (!notificationResult.ok) {
      console.error(notificationResult.message);
    }

    removedClaims += claimsToRemove.length;
  }

  const clearMainOvertimeAssignmentsResult = await clearClaimantAssignmentsForClaims(
    supabase,
    mainScheduleClaimsToRemove.map((claim) => ({
      scheduleId: claim.schedule_id,
      employeeId: claim.employee_id,
      competencyId: claim.competency_id,
      date: claim.assignment_date,
    })),
  );

  if (!clearMainOvertimeAssignmentsResult.ok) {
    return {
      ok: false as const,
      message: clearMainOvertimeAssignmentsResult.message,
      removedAssignments,
      removedSubScheduleAssignments,
      removedClaims,
      touchedMonths: Array.from(touchedMonths),
    };
  }

  const subOvertimeAssignmentDeleteResults = await Promise.all(
    subScheduleClaimsToRemove.map((claim) =>
      supabase
        .from("sub_schedule_assignments")
        .delete()
        .eq("sub_schedule_id", claim.sub_schedule_id)
        .eq("employee_id", claim.employee_id)
        .eq("assignment_date", claim.assignment_date)
        .eq("competency_id", claim.competency_id),
    ),
  );
  const subOvertimeAssignmentDeleteError = subOvertimeAssignmentDeleteResults.find((result) => result.error)?.error;

  if (subOvertimeAssignmentDeleteError) {
    return {
      ok: false as const,
      message: `Could not clear sub-schedule overtime assignments for removed competencies: ${subOvertimeAssignmentDeleteError.message}`,
      removedAssignments,
      removedSubScheduleAssignments,
      removedClaims,
      touchedMonths: Array.from(touchedMonths),
    };
  }

  const mainAssignmentDeleteResults = await Promise.all(
    effectiveRemovals.map((removal) =>
      supabase
        .from("schedule_assignments")
        .delete({ count: "exact" })
        .eq("employee_id", removal.employeeId)
        .in("competency_id", removal.removedCompetencyIds)
        .select("assignment_date"),
    ),
  );
  const mainAssignmentDeleteError = mainAssignmentDeleteResults.find((result) => result.error)?.error;

  for (const result of mainAssignmentDeleteResults) {
    for (const row of (result.data as Array<{ assignment_date: string }> | null) ?? []) {
      touchedMonths.add(row.assignment_date.slice(0, 7));
    }
  }

  if (mainAssignmentDeleteError) {
    return {
      ok: false as const,
      message: `Could not clear main schedule assignments for removed competencies: ${mainAssignmentDeleteError.message}`,
      removedAssignments,
      removedSubScheduleAssignments,
      removedClaims,
      touchedMonths: Array.from(touchedMonths),
    };
  }

  removedAssignments += mainAssignmentDeleteResults.reduce((count, result) => count + (result.count ?? 0), 0);

  const subScheduleAssignmentDeleteResults = await Promise.all(
    effectiveRemovals.map((removal) =>
      supabase
        .from("sub_schedule_assignments")
        .delete({ count: "exact" })
        .eq("employee_id", removal.employeeId)
        .in("competency_id", removal.removedCompetencyIds),
    ),
  );
  const subScheduleAssignmentDeleteError = subScheduleAssignmentDeleteResults.find((result) => result.error)?.error;

  if (subScheduleAssignmentDeleteError) {
    return {
      ok: false as const,
      message: `Could not clear sub-schedule assignments for removed competencies: ${subScheduleAssignmentDeleteError.message}`,
      removedAssignments,
      removedSubScheduleAssignments,
      removedClaims,
      touchedMonths: Array.from(touchedMonths),
    };
  }

  removedSubScheduleAssignments += subScheduleAssignmentDeleteResults.reduce(
    (count, result) => count + (result.count ?? 0),
    0,
  );

  return {
    ok: true as const,
    removedAssignments,
    removedSubScheduleAssignments,
    removedClaims,
    touchedMonths: Array.from(touchedMonths),
  };
}

/** Shared role gate for server actions. Returns null instead of redirecting. */
async function requireActionRole(allowedRoles: AppRole[]) {
  const session = await getAppSession();

  if (!session || !allowedRoles.includes(session.role)) {
    return null;
  }

  return session;
}

/**
 * Hides one notification for good.
 *
 * Dismissing marks the row rather than deleting it: the id is what records that
 * the announcement was made, and a deleted row would be written again the next
 * time the schedule was saved. Constrained to the caller's own recipient id,
 * like every other notification mutation.
 */
export async function dismissNotification(notificationId: string) {
  const session = await requireActionRole(["admin", "leader", "worker"]);

  if (!session?.employeeId || isBlank(notificationId)) {
    return { ok: false, message: "That notification could not be cleared." };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return { ok: false, message: "Supabase is not configured yet. Notifications are unavailable." };
  }

  const { error } = await supabase
    .from("notifications")
    .update({ dismissed_at: new Date().toISOString() })
    .eq("id", notificationId)
    .eq("recipient_employee_id", session.employeeId);

  if (error) {
    return { ok: false, message: `Could not clear that notification: ${error.message}` };
  }

  revalidatePath("/notifications");

  return { ok: true, message: "Notification cleared." };
}

/** Hides everything the viewer can currently see. */
export async function dismissAllNotifications() {
  const session = await requireActionRole(["admin", "leader", "worker"]);

  if (!session?.employeeId) {
    return { ok: false, message: "Sign in to clear your notifications." };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return { ok: false, message: "Supabase is not configured yet. Notifications are unavailable." };
  }

  const { error } = await supabase
    .from("notifications")
    .update({ dismissed_at: new Date().toISOString() })
    .eq("recipient_employee_id", session.employeeId)
    .is("dismissed_at", null);

  if (error) {
    return { ok: false, message: `Could not clear your notifications: ${error.message}` };
  }

  revalidatePath("/notifications");

  return { ok: true, message: "Notifications cleared." };
}

/**
 * Clears the unread state on everything the viewer can see.
 *
 * Constrained to their own recipient id like every other notification
 * mutation: the caller names no recipient, so there is nothing for a crafted
 * request to point at.
 */
export async function markAllNotificationsRead() {
  const session = await requireActionRole(["admin", "leader", "worker"]);

  if (!session?.employeeId) {
    return { ok: false, message: "Your account is not linked to an employee record." };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return { ok: false, message: "Supabase is not configured yet." };
  }

  const { error } = await supabase
    .from("notifications")
    .update({ read_at: new Date().toISOString() })
    .eq("recipient_employee_id", session.employeeId)
    .is("read_at", null);

  if (error) {
    return { ok: false, message: `Could not mark notifications read: ${error.message}` };
  }

  revalidatePath("/notifications");

  return { ok: true, message: "" };
}

/** Marks one notification read, for the row the viewer clicked. */
export async function markNotificationReadById(notificationId: string) {
  const session = await requireActionRole(["admin", "leader", "worker"]);

  if (!session?.employeeId || isBlank(notificationId)) {
    return { ok: false, message: "That notification could not be updated." };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return { ok: false, message: "Supabase is not configured yet." };
  }

  const { error } = await supabase
    .from("notifications")
    .update({ read_at: new Date().toISOString() })
    .eq("id", notificationId)
    .eq("recipient_employee_id", session.employeeId)
    .is("read_at", null);

  if (error) {
    return { ok: false, message: `Could not mark that notification read: ${error.message}` };
  }

  revalidatePath("/notifications");

  return { ok: true, message: "" };
}

export async function markNotificationRead(formData: FormData) {
  const session = await requireActionRole(["admin", "leader", "worker"]);
  const notificationId = String(formData.get("notificationId") ?? "");

  if (!session?.employeeId || isBlank(notificationId)) {
    return;
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return;
  }

  await supabase
    .from("notifications")
    .update({ read_at: new Date().toISOString() })
    .eq("id", notificationId)
    .eq("recipient_employee_id", session.employeeId)
    .is("read_at", null);

  revalidatePath("/notifications");
}

/**
 * Persists scheduler cell edits for a month window.
 *
 * The action upserts non-empty cells, deletes cleared cells, and then
 * immediately re-evaluates overtime so the downstream overtime board does not
 * drift from the new staffing picture.
 */
export async function saveAssignments(input: SaveAssignmentsInput) {
  const session = await requireActionRole(["admin", "leader"]);

  if (!session) {
    return {
      ok: false,
      message: "You do not have permission to change schedule assignments.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message:
        "Supabase is not configured yet. Your draft is still available locally in this browser.",
    };
  }

  const supabaseAdmin = supabase;

  const sessionScope = getSessionScope(session);

  if (!sessionScope) {
    return {
      ok: false,
      message: "Your organizational scope is incomplete. Ask an admin to update your profile.",
    };
  }

  const touchedMonths = Array.from(new Set(input.updates.map((update) => update.date.slice(0, 7))));
  const scopedSnapshots = await Promise.all(
    touchedMonths.map((month) =>
      getScheduleReferenceSnapshot(month, session, {
        includeEmployeeCompetencies: false,
        includeCompetencies: false,
        includeTimeCodes: false,
        includeSubSchedules: false,
        includeAssignments: true,
      }),
    ),
  );
  const scopedEmployeeMap = scopedSnapshots.reduce<Record<string, Employee>>(
    (map, snapshot) => ({
      ...map,
      ...getEmployeeMap(snapshot.schedules),
    }),
    {},
  );
  const scopedAssignmentMap = new Map(
    scopedSnapshots.flatMap((snapshot) =>
      snapshot.assignments.map((assignment) => [
        createAssignmentKey(assignment.scheduleId, assignment.employeeId, assignment.date),
        assignment,
      ] as const),
    ),
  );

  const rowsToUpsert = input.updates
    .filter((update) => update.competencyId || update.timeCodeId || (update.notes?.trim().length ?? 0) > 0)
    .map((update) => {
      const employee = scopedEmployeeMap[update.employeeId];
      const rowScope = employee
        ? {
            companyId: employee.companyId ?? sessionScope.companyId,
            siteId: employee.siteId ?? sessionScope.siteId,
            businessAreaId: employee.businessAreaId ?? sessionScope.businessAreaId,
          }
        : sessionScope;

      return {
        employee_id: update.employeeId,
        schedule_id: update.scheduleId,
        assignment_date: update.date,
        competency_id: update.competencyId,
        time_code_id: update.timeCodeId,
        notes: update.notes?.trim() ? update.notes.trim() : null,
        shift_kind: update.shiftKind,
        ...toDatabaseScope(rowScope),
      };
    });

  const rowsToDelete = input.updates
    .filter((update) => !update.competencyId && !update.timeCodeId && !(update.notes?.trim().length ?? 0))
    .map((update) => ({
      schedule_id: update.scheduleId,
      employee_id: update.employeeId,
      assignment_date: update.date,
    }));

  const overtimeDeleteTargets = rowsToDelete.filter((row) => {
    const existingAssignment = scopedAssignmentMap.get(
      createAssignmentKey(row.schedule_id, row.employee_id, row.assignment_date),
    );

    return Boolean(parseOvertimeAssignmentNote(existingAssignment?.notes).claimantEmployeeId);
  });
  const temporaryLoanDeleteTargets = rowsToDelete.filter((row) => {
    const existingAssignment = scopedAssignmentMap.get(
      createAssignmentKey(row.schedule_id, row.employee_id, row.assignment_date),
    );

    return isTemporaryLoanAssignment(existingAssignment?.notes);
  });
  const temporaryLoanRewriteTargets = rowsToUpsert.filter((row) => {
    const existingAssignment = scopedAssignmentMap.get(
      createAssignmentKey(row.schedule_id, row.employee_id, row.assignment_date),
    );

    return isTemporaryLoanAssignment(existingAssignment?.notes) && existingAssignment?.notes !== row.notes;
  });

  if (overtimeDeleteTargets.length > 0) {
    return {
      ok: false,
      message:
        "Overtime-filled cells cannot be cleared from the schedule directly. Release the posting from the Overtime page instead.",
    };
  }

  if (temporaryLoanDeleteTargets.length > 0 || temporaryLoanRewriteTargets.length > 0) {
    return {
      ok: false,
      message: "Temporary loan cells cannot be edited directly. Cancel the temporary loan first.",
    };
  }

  /**
   * The home/original schedule is the source of truth for borrowed work. If a
   * planner clears that source row, any same-day borrowed rows for the worker on
   * other schedules should disappear as well so the person is not still shown as
   * covering elsewhere.
   */
  async function propagateBorrowedDeletes() {
    const propagationTargets = Array.from(
      new Map(
        rowsToDelete.flatMap((row) => {
          const employee = scopedEmployeeMap[row.employee_id];

          if (!employee || employee.scheduleId !== row.schedule_id) {
            return [];
          }

          const propagationKey = `${row.employee_id}:${row.assignment_date}:${employee.scheduleId}`;
          return [[propagationKey, {
            employeeId: row.employee_id,
            assignmentDate: row.assignment_date,
            homeScheduleId: employee.scheduleId,
          }]];
        }),
      ).values(),
    );

    if (propagationTargets.length === 0) {
      return null;
    }

    const propagationResults = await Promise.all(
      propagationTargets.map((target) =>
        supabaseAdmin
          .from("schedule_assignments")
          .delete()
          .eq("employee_id", target.employeeId)
          .eq("assignment_date", target.assignmentDate)
          .neq("schedule_id", target.homeScheduleId),
      ),
    );

    return propagationResults.find((result) => result.error)?.error ?? null;
  }

  if (rowsToUpsert.length > 0) {
    const saveResults = await Promise.all(
      rowsToUpsert.map(async (row) => {
        /**
         * Use update-then-insert instead of `upsert(... onConflict)`.
         *
         * Why: older and live databases have moved through a few versions of
         * `schedule_assignments` while schedule scoping was added. If the
         * physical unique constraint does not exactly match the conflict target
         * the client specifies, Postgres rejects the entire save. Updating by
         * the business key first keeps schedule edits durable even when the
         * supporting index/constraint shape is slightly different.
         */
        const updateResult = await supabaseAdmin
          .from("schedule_assignments")
          .update(row)
          .eq("employee_id", row.employee_id)
          .eq("schedule_id", row.schedule_id)
          .eq("assignment_date", row.assignment_date)
          .select("employee_id");

        if (updateResult.error) {
          return updateResult.error;
        }

        if ((updateResult.data ?? []).length > 0) {
          return null;
        }

        const insertResult = await supabaseAdmin.from("schedule_assignments").insert(row);

        return insertResult.error;
      }),
    );

    const error = saveResults.find(Boolean);

    if (error) {
      return {
        ok: false,
        message: `Could not save assignments: ${error.message}`,
      };
    }
  }

  if (rowsToDelete.length > 0) {
    const deleteResults = await Promise.all(
      rowsToDelete.map((row) =>
        supabaseAdmin
          .from("schedule_assignments")
          .delete()
          .eq("employee_id", row.employee_id)
          .eq("schedule_id", row.schedule_id)
          .eq("assignment_date", row.assignment_date),
      ),
    );

    const firstDeleteError = deleteResults.find((result) => result.error)?.error;

    if (firstDeleteError) {
      return {
        ok: false,
        message: `Could not clear assignments: ${firstDeleteError.message}`,
      };
    }

    const propagatedDeleteError = await propagateBorrowedDeletes();

    if (propagatedDeleteError) {
      return {
        ok: false,
        message: `Cleared the original assignment, but borrowed-row cleanup failed: ${propagatedDeleteError.message}`,
      };
    }
  }

  const cleanupResult = await removeStaleOvertimeClaims(
    supabase,
    input.updates.map((update) => update.date.slice(0, 7)),
    session,
  );

  revalidatePath("/schedule");
  revalidatePath("/schedule/print");
  revalidatePath("/overtime");

  return {
    ok: true,
    message: cleanupResult.ok
      ? cleanupResult.removedClaims > 0
        ? `Assignments saved. Removed ${cleanupResult.removedClaims} overtime claim${cleanupResult.removedClaims === 1 ? "" : "s"} that were no longer needed.`
        : "Assignments saved to Supabase."
      : cleanupResult.message,
  };
}

export async function loadTemporaryLoanSchedules() {
  const session = await requireActionRole(["admin", "leader"]);
  return session ? getTemporaryLoanSchedules(session) : null;
}

export async function createTemporaryLoan(input: CreateTemporaryLoanInput) {
  const session = await requireActionRole(["admin", "leader"]);

  if (!session) {
    return {
      ok: false,
      message: "You do not have permission to create temporary loans.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Temporary loans are unavailable.",
    };
  }

  const dates = uniqueSortedDates(input.dates);

  if (dates.length === 0) {
    return {
      ok: false,
      message: "Choose at least one loan date.",
    };
  }

  const month = dates[0].slice(0, 7);

  if (dates.some((date) => date.slice(0, 7) !== month)) {
    return {
      ok: false,
      message: "Temporary loans can only use dates from one visible month.",
    };
  }

  const snapshot = await getScheduleReferenceSnapshot(month, session, {
    includeEmployeeCompetencies: true,
    includeCompetencies: true,
    includeTimeCodes: false,
    includeSubSchedules: true,
    includeAssignments: true,
    includeSubScheduleAssignments: true,
    includeOvertimeClaims: true,
    includeCompletedSets: true,
    assignmentWindow: "month",
    completedSetWindow: "month",
  });
  const employeeMap = getEmployeeMap(snapshot.schedules);
  const employee = employeeMap[input.employeeId];
  const sourceSchedule = employee ? getScheduleById(snapshot, employee.scheduleId) : null;
  const targetSchedule = getScheduleById(snapshot, input.targetScheduleId);
  const competency = snapshot.competencies.find((entry) => entry.id === input.competencyId) ?? null;

  if (!employee) {
    return {
      ok: false,
      message: "Could not resolve the selected worker.",
    };
  }

  if (!sourceSchedule) {
    return {
      ok: false,
      message: `${employee.name} does not have an assigned home shift for temporary loans.`,
    };
  }

  if (!targetSchedule) {
    return {
      ok: false,
      message: "Could not resolve the target shift.",
    };
  }

  if (sourceSchedule.id === targetSchedule.id) {
    return {
      ok: false,
      message: "Choose a different target shift for the temporary loan.",
    };
  }

  const sourceScope = {
    companyId: sourceSchedule.companyId ?? employee.companyId ?? session.companyId ?? "",
    siteId: sourceSchedule.siteId ?? employee.siteId ?? session.siteId ?? "",
    businessAreaId: sourceSchedule.businessAreaId ?? employee.businessAreaId ?? session.businessAreaId ?? "",
  };
  const targetScope = {
    companyId: targetSchedule.companyId ?? session.companyId ?? "",
    siteId: targetSchedule.siteId ?? session.siteId ?? "",
    businessAreaId: targetSchedule.businessAreaId ?? session.businessAreaId ?? "",
  };

  if (!canAccessScope(session, sourceScope) || !canAccessScope(session, targetScope)) {
    return {
      ok: false,
      message: "You do not have permission to create a temporary loan for those shifts.",
    };
  }

  if (!competency || !targetSchedule.competencyIds.includes(competency.id)) {
    return {
      ok: false,
      message: "Choose a competency used by the target shift.",
    };
  }

  if (!employee.competencyIds.includes(competency.id)) {
    return {
      ok: false,
      message: `${employee.name} is not competent in ${competency.label}.`,
    };
  }

  const assignmentMap = new Map(
    snapshot.assignments.map((assignment) => [
      createAssignmentKey(assignment.scheduleId, assignment.employeeId, assignment.date),
      assignment,
    ]),
  );
  const sourceExistingAssignments = new Map(
    snapshot.assignments
      .filter((assignment) => assignment.scheduleId === sourceSchedule.id && assignment.employeeId === employee.id)
      .map((assignment) => [
        createAssignmentKey(assignment.scheduleId, assignment.employeeId, assignment.date),
        {
          competency_id: assignment.competencyId,
          time_code_id: assignment.timeCodeId,
          notes: assignment.notes ?? null,
        },
      ]),
  );
  const lockedCompletedSets = Array.from(
    new Map(
      snapshot.completedSets
        .filter(
          (completedSet) =>
            (completedSet.scheduleId === sourceSchedule.id || completedSet.scheduleId === targetSchedule.id) &&
            dates.some((date) => date >= completedSet.startDate && date <= completedSet.endDate),
        )
        .map((completedSet) => [
          `${completedSet.month}:${createSetRangeKey(completedSet.scheduleId, completedSet.startDate, completedSet.endDate)}`,
          completedSet,
        ]),
    ).values(),
  );
  const unlockCompletedSets = async () => {
    if (lockedCompletedSets.length === 0) {
      return null;
    }

    const results = await Promise.all(
      lockedCompletedSets.map((completedSet) =>
        supabase
          .from("completed_sets")
          .delete()
          .eq("schedule_id", completedSet.scheduleId)
          .eq("month_key", completedSet.month)
          .eq("start_date", completedSet.startDate)
          .eq("end_date", completedSet.endDate),
      ),
    );

    return results.find((result) => result.error)?.error ?? null;
  };
  const relockCompletedSets = async () => {
    if (lockedCompletedSets.length === 0) {
      return null;
    }

    const { error } = await supabase.from("completed_sets").upsert(
      lockedCompletedSets.map((completedSet) => ({
        schedule_id: completedSet.scheduleId,
        month_key: completedSet.month,
        start_date: completedSet.startDate,
        end_date: completedSet.endDate,
        company_id: completedSet.companyId ?? "",
        site_id: completedSet.siteId ?? "",
        business_area_id: completedSet.businessAreaId ?? "",
      })),
      {
        onConflict: "schedule_id,month_key,start_date,end_date",
      },
    );

    return error ?? null;
  };

  for (const date of dates) {
    const sourceShiftKind = shiftForDate(sourceSchedule, date);
    const targetShiftKind = shiftForDate(targetSchedule, date);

    if (sourceShiftKind === "OFF") {
      return {
        ok: false,
        message: `${employee.name} is off on ${date}; temporary loans must be regular worked days.`,
      };
    }

    if (targetShiftKind === "OFF") {
      return {
        ok: false,
        message: `${targetSchedule.name} is off on ${date}; choose a target worked day.`,
      };
    }

    if (
      snapshot.overtimeClaims.some((claim) => claim.employeeId === employee.id && claim.date === date) ||
      snapshot.subScheduleAssignments.some(
        (assignment) =>
          assignment.employeeId === employee.id &&
          assignment.date === date &&
          Boolean(assignment.competencyId || assignment.timeCodeId || assignment.notes),
      )
    ) {
      return {
        ok: false,
        message: `${employee.name} already has another assignment on ${date}.`,
      };
    }

    for (const assignment of snapshot.assignments) {
      if (assignment.employeeId !== employee.id || assignment.date !== date) {
        continue;
      }

      const isSourceCell = assignment.scheduleId === sourceSchedule.id;
      const isPlainSourceCell =
        isSourceCell &&
        !isOvertimeGeneratedAssignment(assignment.notes) &&
        !isMutualGeneratedAssignment(assignment.notes) &&
        !isTemporaryLoanAssignment(assignment.notes);

      if (!isPlainSourceCell) {
        return {
          ok: false,
          message: `${employee.name} already has a borrowed, overtime, mutual, or loan assignment on ${date}.`,
        };
      }
    }

    const targetKey = createAssignmentKey(targetSchedule.id, employee.id, date);
    const targetAssignment = assignmentMap.get(targetKey);

    if (targetAssignment && (targetAssignment.competencyId || targetAssignment.timeCodeId || targetAssignment.notes)) {
      return {
        ok: false,
        message: `${employee.name} already has a target-shift row on ${date}.`,
      };
    }
  }

  const loanId = `loan-${targetSchedule.id}-${employee.id}-${Date.now().toString(36)}-${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  const loanRows = buildTemporaryLoanAssignmentRows({
    loanId,
    employeeId: employee.id,
    sourceScheduleId: sourceSchedule.id,
    targetScheduleId: targetSchedule.id,
    targetCompetencyId: competency.id,
    dates,
    sourceShiftForDate: (date) => shiftForDate(sourceSchedule, date),
    targetShiftForDate: (date) => shiftForDate(targetSchedule, date),
    existingSourceAssignments: sourceExistingAssignments,
  }).map((row) => ({
    ...row,
    ...toDatabaseScope(row.schedule_id === sourceSchedule.id ? sourceScope : targetScope),
  }));

  const unlockError = await unlockCompletedSets();

  if (unlockError) {
    return {
      ok: false,
      message: `Could not temporarily unlock completed sets for the loan: ${unlockError.message}`,
    };
  }

  const { error: assignmentError } = await supabase.from("schedule_assignments").upsert(loanRows, {
    onConflict: "schedule_id,employee_id,assignment_date",
  });

  if (assignmentError) {
    const relockError = await relockCompletedSets();

    return {
      ok: false,
      message: relockError
        ? `Could not create temporary loan: ${assignmentError.message} Also could not relock completed sets: ${relockError.message}`
        : `Could not create temporary loan: ${assignmentError.message}`,
    };
  }

  const relockError = await relockCompletedSets();

  if (relockError) {
    return {
      ok: false,
      message: `Temporary loan was created, but completed sets could not be relocked: ${relockError.message}`,
    };
  }

  const notificationResult = await createTemporaryLoanNotifications(supabase, [
    {
      employeeId: employee.id,
      title: "Temporary shift loan",
      body: `You have been temporarily loaned from ${sourceSchedule.name} to ${targetSchedule.name} for ${dates.length} date${dates.length === 1 ? "" : "s"} starting ${dates[0]}.`,
      month,
      scope: sourceScope,
    },
  ]);
  const cleanupResult = await removeStaleOvertimeClaims(supabase, [month], session);

  revalidatePath("/schedule");
  revalidatePath("/schedule/print");
  revalidatePath("/overtime");
  revalidatePath("/notifications");

  const warnings = [
    notificationResult.ok ? "" : ` Notification was not sent: ${notificationResult.message}`,
    cleanupResult.ok ? "" : ` Overtime cleanup warning: ${cleanupResult.message}`,
  ].join("");

  return {
    ok: true,
    message: `${employee.name} was loaned to ${targetSchedule.name}.${warnings}`,
  };
}

export async function cancelTemporaryLoan(input: CancelTemporaryLoanInput) {
  const session = await requireActionRole(["admin", "leader"]);

  if (!session) {
    return {
      ok: false,
      message: "You do not have permission to cancel temporary loans.",
    };
  }

  if (isBlank(input.loanId)) {
    return {
      ok: false,
      message: "Could not resolve that temporary loan.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Temporary loans are unavailable.",
    };
  }

  const { data, error } = await supabase
    .from("schedule_assignments")
    .select("employee_id, schedule_id, assignment_date, competency_id, time_code_id, notes, shift_kind, company_id, site_id, business_area_id")
    .like("notes", `LOAN|id:${input.loanId}|%`);

  if (error) {
    return {
      ok: false,
      message: `Could not load temporary loan rows: ${error.message}`,
    };
  }

  const rows = ((data as Array<{
    employee_id: string;
    schedule_id: string;
    assignment_date: string;
    competency_id: string | null;
    time_code_id: string | null;
    notes: string | null;
    shift_kind: ShiftKind;
  } & ScopedDatabaseRow> | null) ?? [])
    .map((row) => ({
      ...row,
      parsed: parseTemporaryLoanAssignmentNote(row.notes),
    }))
    .filter((row) => row.parsed.loanId === input.loanId);

  if (rows.length === 0) {
    return {
      ok: false,
      message: "That temporary loan was not found.",
    };
  }

  if (rows.some((row) => !canAccessScope(session, scopeFromRow(row)))) {
    return {
      ok: false,
      message: "You do not have permission to cancel that temporary loan.",
    };
  }

  const month = rows[0].assignment_date.slice(0, 7);
  const snapshot = await getScheduleReferenceSnapshot(month, session, {
    includeEmployeeCompetencies: true,
    includeCompetencies: false,
    includeTimeCodes: false,
    includeSubSchedules: false,
    includeAssignments: false,
  });
  const employeeMap = getEmployeeMap(snapshot.schedules);
  const employee = employeeMap[rows[0].employee_id] ?? null;
  const sourceScheduleId = rows.find((row) => row.parsed.sourceScheduleId)?.parsed.sourceScheduleId ?? null;
  const targetScheduleId = rows.find((row) => row.parsed.targetScheduleId)?.parsed.targetScheduleId ?? null;
  const sourceSchedule = sourceScheduleId ? getScheduleById(snapshot, sourceScheduleId) : null;
  const targetSchedule = targetScheduleId ? getScheduleById(snapshot, targetScheduleId) : null;
  const sourceRows = rows.filter((row) => row.parsed.role === "source");
  const restoreRows = sourceRows.flatMap<TemporaryLoanAssignmentRow>((row) => {
    if (!row.parsed.originalCompetencyId && !row.parsed.originalTimeCodeId && !row.parsed.originalNotes) {
      return [];
    }

    return [{
      employee_id: row.employee_id,
      schedule_id: row.schedule_id,
      assignment_date: row.assignment_date,
      competency_id: row.parsed.originalCompetencyId,
      time_code_id: row.parsed.originalTimeCodeId,
      notes: row.parsed.originalNotes,
      shift_kind: row.shift_kind,
      company_id: row.company_id,
      site_id: row.site_id,
      business_area_id: row.business_area_id,
    }];
  });
  const deleteResults = await Promise.all(
    rows.map((row) =>
      supabase
        .from("schedule_assignments")
        .delete()
        .eq("employee_id", row.employee_id)
        .eq("schedule_id", row.schedule_id)
        .eq("assignment_date", row.assignment_date)
        .like("notes", `LOAN|id:${input.loanId}|%`),
    ),
  );
  const deleteError = deleteResults.find((result) => result.error)?.error;

  if (deleteError) {
    return {
      ok: false,
      message: `Could not cancel temporary loan: ${deleteError.message}`,
    };
  }

  if (restoreRows.length > 0) {
    const { error: restoreError } = await supabase.from("schedule_assignments").upsert(restoreRows, {
      onConflict: "schedule_id,employee_id,assignment_date",
    });

    if (restoreError) {
      return {
        ok: false,
        message: `Temporary loan was removed, but the home shift could not be restored: ${restoreError.message}`,
      };
    }
  }

  const notificationScope = rows.find((row) => row.parsed.role === "source");
  const notificationResult =
    employee && notificationScope
      ? await createTemporaryLoanNotifications(supabase, [
          {
            employeeId: employee.id,
            title: "Temporary shift loan cancelled",
            body: `Your temporary loan${sourceSchedule && targetSchedule ? ` from ${sourceSchedule.name} to ${targetSchedule.name}` : ""} has been cancelled.`,
            month,
            scope: scopeFromRow(notificationScope),
          },
        ])
      : { ok: true as const };
  const cleanupResult = await removeStaleOvertimeClaims(supabase, [month], session);

  revalidatePath("/schedule");
  revalidatePath("/schedule/print");
  revalidatePath("/overtime");
  revalidatePath("/notifications");

  const warnings = [
    notificationResult.ok ? "" : ` Notification was not sent: ${notificationResult.message}`,
    cleanupResult.ok ? "" : ` Overtime cleanup warning: ${cleanupResult.message}`,
  ].join("");

  return {
    ok: true,
    message: `Temporary loan cancelled.${warnings}`,
  };
}

export async function saveScheduleEmployeeOrder(input: SaveScheduleEmployeeOrderInput) {
  const session = await requireActionRole(["admin", "leader"]);

  if (!session) {
    return {
      ok: false,
      message: "You do not have permission to change shift display order.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Shift display order could not be saved.",
    };
  }

  const sessionScope = getSessionScope(session);

  if (!sessionScope) {
    return {
      ok: false,
      message: "Your organizational scope is incomplete. Ask an admin to update your profile.",
    };
  }

  const scheduleResult = await supabase
    .from("schedules")
    .select("id, company_id, site_id, business_area_id")
    .eq("id", input.scheduleId)
    .maybeSingle();

  const scheduleScopeRow = scheduleResult.data as ({ id: string } & ScopedDatabaseRow) | null;

  if (scheduleResult.error || !scheduleScopeRow) {
    return {
      ok: false,
      message: "Could not resolve the selected shift.",
    };
  }

  const scheduleScope = scopeFromRow(scheduleScopeRow);

  if (!canAccessScope(session, scheduleScope)) {
    return {
      ok: false,
      message: "You do not have permission to save order for that shift.",
    };
  }

  const snapshot = await getScheduleReferenceSnapshot(getCurrentUtcDateKey().slice(0, 7), session, {
    includeEmployeeCompetencies: false,
    includeCompetencies: false,
    includeTimeCodes: false,
    includeSubSchedules: false,
  });
  const schedule = getScheduleById(snapshot, input.scheduleId);

  if (!schedule) {
    return {
      ok: false,
      message: "Could not load workers for that shift.",
    };
  }

  const validEmployeeIds = new Set(schedule.employees.map((employee) => employee.id));
  const orderedEmployeeIds = Array.from(new Set(input.employeeIds)).filter((employeeId) =>
    validEmployeeIds.has(employeeId),
  );
  const missingEmployeeIds = schedule.employees
    .map((employee) => employee.id)
    .filter((employeeId) => !orderedEmployeeIds.includes(employeeId));
  const completeEmployeeIds = [...orderedEmployeeIds, ...missingEmployeeIds];
  const { error: deleteError } = await supabase
    .from("schedule_employee_order")
    .delete()
    .eq("schedule_id", input.scheduleId);

  if (deleteError) {
    return {
      ok: false,
      message: `Could not clear existing shift order: ${deleteError.message}`,
    };
  }

  if (completeEmployeeIds.length > 0) {
    const rows = completeEmployeeIds.map((employeeId, index) => ({
      schedule_id: input.scheduleId,
      employee_id: employeeId,
      sort_order: index,
      ...toDatabaseScope(scheduleScope),
    }));

    const { error: insertError } = await supabase
      .from("schedule_employee_order")
      .insert(rows);

    if (insertError) {
      return {
        ok: false,
        message: `Could not save shift order: ${insertError.message}`,
      };
    }
  }

  revalidatePath("/schedule");
  revalidatePath("/schedule/print");

  return {
    ok: true,
    message: "Shift display order saved.",
  };
}

/**
 * Marks a worked set complete or reopens it for edits.
 *
 * Completion state drives overtime publishing, so this action also triggers the
 * overtime recalculation and cleanup flow that keeps the overtime board aligned
 * with the schedule.
 */
export async function setScheduleSetCompletion(input: SetScheduleCompletionInput) {
  const session = await requireActionRole(["admin", "leader"]);

  if (!session) {
    return {
      ok: false,
      message: "You do not have permission to complete sets.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Set completion is unavailable.",
    };
  }

  const scheduleResult = await supabase
    .from("schedules")
    .select("id, company_id, site_id, business_area_id")
    .eq("id", input.scheduleId)
    .maybeSingle();

  const scheduleScopeRow = scheduleResult.data as ({ id: string } & ScopedDatabaseRow) | null;

  if (scheduleResult.error || !scheduleScopeRow) {
    return {
      ok: false,
      message: "Could not resolve that shift for set completion.",
    };
  }

  const scheduleScope = scopeFromRow(scheduleScopeRow);

  if (!canAccessScope(session, scheduleScope)) {
    return {
      ok: false,
      message: "You do not have permission to complete sets for that shift.",
    };
  }

  if (
    isBlank(input.scheduleId) ||
    isBlank(input.startDate) ||
    isBlank(input.endDate)
  ) {
    return {
      ok: false,
      message: "Set completion is missing required details.",
    };
  }

  const touchedMonths = getMonthKeysForDateRange(input.startDate, input.endDate);

  const deleteCompletedSetRows = () =>
    supabase
      .from("completed_sets")
      .delete()
      .eq("schedule_id", input.scheduleId)
      .lte("start_date", input.endDate)
      .gte("end_date", input.startDate);

  if (input.isComplete) {
    const { error: deleteError } = await deleteCompletedSetRows();

    if (deleteError) {
      return {
        ok: false,
        message: `Could not refresh set completion state: ${deleteError.message}`,
      };
    }

    const rows = touchedMonths.map((monthKey) => ({
      schedule_id: input.scheduleId,
      month_key: monthKey,
      start_date: input.startDate,
      end_date: input.endDate,
      ...toDatabaseScope(scheduleScope),
    }));
    const { error } = await supabase.from("completed_sets").upsert(rows, {
      onConflict: "schedule_id,month_key,start_date,end_date",
    });

    if (error) {
      return {
        ok: false,
        message: `Could not mark that set complete: ${error.message}`,
      };
    }

    const cleanupResult = await removeStaleOvertimeClaims(supabase, touchedMonths, session);

    revalidatePath("/schedule");
    revalidatePath("/overtime");

    return {
      ok: true,
      message: cleanupResult.ok
        ? cleanupResult.removedClaims > 0
          ? `Set marked schedule complete. Removed ${cleanupResult.removedClaims} overtime claim${cleanupResult.removedClaims === 1 ? "" : "s"} that were no longer needed.`
          : "Set marked schedule complete."
        : cleanupResult.message,
    };
  } else {
    const { error } = await deleteCompletedSetRows();

    if (error) {
      return {
        ok: false,
        message: `Could not unmark that set: ${error.message}`,
      };
    }

    const cleanupResult = await removeStaleOvertimeClaims(supabase, touchedMonths, session, [
      {
        scheduleId: input.scheduleId,
        startDate: input.startDate,
        endDate: input.endDate,
      },
    ]);

    revalidatePath("/schedule");
    revalidatePath("/overtime");

    return {
      ok: true,
      message: cleanupResult.ok
        ? cleanupResult.removedClaims > 0
          ? `Set reopened for edits. Removed ${cleanupResult.removedClaims} overtime claim${cleanupResult.removedClaims === 1 ? "" : "s"} that were no longer needed.`
          : "Set reopened for edits. Existing valid overtime claims were kept."
        : cleanupResult.message,
    };
  }
}

/**
 * Creates a leader/admin-authored overtime posting that should appear on the
 * board even when it was not auto-derived from a completed-set shortage.
 */
export async function createManualOvertimePosting(input: CreateManualOvertimePostingInput) {
  const session = await requireActionRole(["admin", "leader"]);

  if (!session) {
    return {
      ok: false,
      message: "You do not have permission to create overtime postings.",
    };
  }

  const sessionScope = getSessionScope(session);

  if (!sessionScope) {
    return {
      ok: false,
      message: "Your organizational scope is incomplete. Ask an admin to update your profile.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Overtime postings are unavailable.",
    };
  }

  const dates = uniqueSortedDates(input.dates);
  const slotCount = Math.max(1, Math.trunc(input.slotCount || 1));

  if (dates.length === 0) {
    return {
      ok: false,
      message: "Select at least one date for the posting.",
    };
  }

  const monthKeys = Array.from(new Set(dates.map((date) => date.slice(0, 7))));

  if (monthKeys.length !== 1) {
    return {
      ok: false,
      message: "Manual overtime postings must stay within a single month.",
    };
  }

  const month = monthKeys[0] ?? "";
  const snapshot = await getScheduleReferenceSnapshot(month, session, {
    // Required: eligibility starts by testing the posting's competency against
    // the employee's own, so leaving these out makes every worker read as
    // unqualified and the posting notifies nobody.
    includeEmployeeCompetencies: true,
    includeCompetencies: true,
    includeTimeCodes: true,
    includeSubSchedules: true,
    includeManualOvertimePostings: true,
  });
  const targetScheduleId = input.scheduleId ?? null;
  const targetSubScheduleId = input.subScheduleId ?? null;
  const targetCompetencyId = input.competencyId ?? null;
  const targetTimeCodeId = input.timeCodeId ?? null;
  const targetAssignmentId = targetCompetencyId ?? targetTimeCodeId;
  const schedule = targetScheduleId ? getScheduleById(snapshot, targetScheduleId) : null;
  const subSchedule = targetSubScheduleId
    ? snapshot.subSchedules.find((entry) => entry.id === targetSubScheduleId) ?? null
    : null;
  const competency = targetCompetencyId
    ? snapshot.competencies.find((entry) => entry.id === targetCompetencyId) ?? null
    : null;
  const timeCode = targetTimeCodeId
    ? snapshot.timeCodes.find((entry) => entry.id === targetTimeCodeId) ?? null
    : null;

  if ((targetScheduleId ? 1 : 0) + (targetSubScheduleId ? 1 : 0) !== 1) {
    return {
      ok: false,
      message: "Choose exactly one target: either a main schedule or a sub-schedule.",
    };
  }

  if ((targetCompetencyId ? 1 : 0) + (targetTimeCodeId ? 1 : 0) !== 1) {
    return {
      ok: false,
      message: "Choose exactly one overtime assignment: either a competency or a time code.",
    };
  }

  if ((!schedule && !subSchedule) || (!competency && !timeCode)) {
    return {
      ok: false,
      message: "Could not find the selected target or assignment.",
    };
  }

  if (schedule && competency && !schedule.competencyIds.includes(competency.id)) {
    return {
      ok: false,
      message: "That competency is not enabled for the selected main schedule.",
    };
  }

  if (subSchedule && competency && !subSchedule.competencyIds.includes(competency.id)) {
    return {
      ok: false,
      message: "That competency is not enabled for the selected sub-schedule.",
    };
  }

  if (timeCode && timeCode.usageMode === "projected_only") {
    return {
      ok: false,
      message: "Projected-only time codes cannot be used for overtime postings.",
    };
  }

  const shiftKinds = schedule ? dates.map((date) => shiftForDate(schedule, date)) : dates.map(() => "DAY" as const);

  if (schedule && shiftKinds.some((shiftKind) => shiftKind === "OFF")) {
    return {
      ok: false,
      message: "Manual overtime postings can only be created on worked schedule days.",
    };
  }

  const uniqueShiftKinds = Array.from(new Set(shiftKinds));

  if (uniqueShiftKinds.length !== 1 || uniqueShiftKinds[0] === "OFF") {
    return {
      ok: false,
      message: "Select dates from the same shift segment only.",
    };
  }

  const duplicatePosting = snapshot.manualOvertimePostings.find(
    (posting) =>
      posting.scheduleId === targetScheduleId &&
      (posting.subScheduleId ?? null) === targetSubScheduleId &&
      (posting.competencyId ?? null) === targetCompetencyId &&
      (posting.timeCodeId ?? null) === targetTimeCodeId &&
      posting.dates.length === dates.length &&
      posting.dates.every((date, index) => date === dates[index]),
  );

  if (duplicatePosting) {
    const { error: updateError } = await supabase
      .from("manual_overtime_postings")
      .update({
        slot_count: duplicatePosting.slotCount + slotCount,
      })
      .eq("id", duplicatePosting.id);

    if (updateError) {
      return {
        ok: false,
        message: `Could not expand overtime posting capacity: ${updateError.message}`,
      };
    }

    revalidatePath("/overtime");
    revalidatePath("/sub-schedules");

    return {
      ok: true,
      message: `Added ${slotCount} more ${(competency?.code ?? timeCode?.code) || "assignment"} slot${slotCount === 1 ? "" : "s"} to the existing posting${subSchedule ? ` on ${subSchedule.name}` : ""}.`,
    };
  }

  const postingScope = {
    companyId: schedule?.companyId ?? subSchedule?.companyId ?? sessionScope.companyId,
    siteId: schedule?.siteId ?? subSchedule?.siteId ?? sessionScope.siteId,
    businessAreaId: schedule?.businessAreaId ?? subSchedule?.businessAreaId ?? sessionScope.businessAreaId,
  };

  const postingId = `manual-ot-${crypto.randomUUID()}`;
  const { error } = await supabase.from("manual_overtime_postings").insert({
    id: postingId,
    schedule_id: schedule?.id ?? null,
    sub_schedule_id: subSchedule?.id ?? null,
    competency_id: competency?.id ?? null,
    time_code_id: timeCode?.id ?? null,
    slot_count: slotCount,
    month_key: month,
    shift_kind: uniqueShiftKinds[0],
    posting_dates: dates,
    ...toDatabaseScope(postingScope),
  });

  if (error) {
    return {
      ok: false,
      message: `Could not create overtime posting: ${error.message}`,
    };
  }

  // The posting is committed from here on. Telling people about it is a
  // separate concern and must not be able to undo it.
  const notified = await createOvertimePostingNotifications(supabase, {
    postingId,
    competencyId: competency?.id ?? null,
    dates,
    month,
    assignmentLabel: (competency?.code ?? timeCode?.code) || "overtime",
    scheduleName: schedule?.name ?? subSchedule?.name ?? "the schedule",
    scope: postingScope,
    snapshot,
  });

  revalidatePath("/overtime");
  revalidatePath("/sub-schedules");
  revalidatePath("/notifications");

  const createdMessage = `Manual overtime posting created for ${slotCount} ${(competency?.code ?? timeCode?.code) || "assignment"} slot${slotCount === 1 ? "" : "s"}${subSchedule ? ` on ${subSchedule.name}` : ""}.`;

  return {
    ok: true,
    message: notified.ok
      ? `${createdMessage}${notified.notified > 0 ? ` ${notified.notified} eligible worker${notified.notified === 1 ? "" : "s"} notified.` : " No eligible workers to notify."}`
      : `${createdMessage} Notifications could not be sent — the posting is live and can be shared manually.`,
  };
}

/**
 * Deletes a manual overtime posting, automatically releasing any claims and
 * clearing their derived assignments first.
 */
export async function deleteManualOvertimePosting(input: DeleteManualOvertimePostingInput) {
  const session = await requireActionRole(["admin", "leader"]);

  if (!session) {
    return {
      ok: false,
      message: "You do not have permission to delete overtime postings.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Overtime postings are unavailable.",
    };
  }

  const { data: posting, error: postingError } = await supabase
    .from("manual_overtime_postings")
    .select("id, schedule_id, sub_schedule_id, competency_id, time_code_id, company_id, site_id, business_area_id")
    .eq("id", input.postingId)
    .maybeSingle();

  if (postingError) {
    return {
      ok: false,
      message: `Could not load overtime posting: ${postingError.message}`,
    };
  }

  if (!posting) {
    return {
      ok: false,
      message: "That overtime posting no longer exists.",
    };
  }

  if (!canAccessScope(session, scopeFromRow(posting))) {
    return {
      ok: false,
      message: "You do not have access to that overtime posting.",
    };
  }

  const { data: claims, count, error: claimsError } = await supabase
    .from("overtime_claims")
    .select(
      "id, schedule_id, sub_schedule_id, employee_id, competency_id, time_code_id, assignment_date",
      { count: "exact" },
    )
    .eq("manual_posting_id", input.postingId);

  if (claimsError) {
    return {
      ok: false,
      message: `Could not verify overtime claim status: ${claimsError.message}`,
    };
  }

  const claimRows = ((claims as Array<{
    id: string;
    schedule_id: string | null;
    sub_schedule_id: string | null;
    employee_id: string;
    competency_id: string | null;
    time_code_id: string | null;
    assignment_date: string;
  }> | null) ?? []);

  const mainScheduleClaims = claimRows
    .filter((claim): claim is typeof claim & { schedule_id: string } => Boolean(claim.schedule_id))
    .map((claim) => ({
      scheduleId: claim.schedule_id,
      employeeId: claim.employee_id,
      competencyId: claim.competency_id ?? claim.time_code_id ?? "",
      date: claim.assignment_date,
    }))
    .filter((claim) => Boolean(claim.competencyId));

  const subScheduleClaims = claimRows.filter(
    (claim): claim is typeof claim & { sub_schedule_id: string } => Boolean(claim.sub_schedule_id),
  );
  let notificationWarning = "";

  if (mainScheduleClaims.length > 0) {
    const restoreResult = await restoreSwappedAssignmentsForClaims(supabase, mainScheduleClaims);

    if (!restoreResult.ok) {
      return {
        ok: false,
        message: restoreResult.message,
      };
    }

    const clearAssignmentsResult = await clearClaimantAssignmentsForClaims(supabase, mainScheduleClaims);

    if (!clearAssignmentsResult.ok) {
      return {
        ok: false,
        message: clearAssignmentsResult.message,
      };
    }
  }

  if (subScheduleClaims.length > 0) {
    const deleteResults = await Promise.all(
      subScheduleClaims.map((claim) =>
        (claim.competency_id
          ? supabase
              .from("sub_schedule_assignments")
              .delete()
              .eq("sub_schedule_id", claim.sub_schedule_id)
              .eq("employee_id", claim.employee_id)
              .eq("assignment_date", claim.assignment_date)
              .eq("competency_id", claim.competency_id)
          : supabase
              .from("sub_schedule_assignments")
              .delete()
              .eq("sub_schedule_id", claim.sub_schedule_id)
              .eq("employee_id", claim.employee_id)
              .eq("assignment_date", claim.assignment_date)
              .eq("time_code_id", claim.time_code_id!)),
      ),
    );

    const deleteError = deleteResults.find((result) => result.error)?.error;

    if (deleteError) {
      return {
        ok: false,
        message: `Could not clear sub-schedule overtime assignments: ${deleteError.message}`,
      };
    }
  }

  if ((count ?? 0) > 0) {
    const { error: claimDeleteError } = await supabase
      .from("overtime_claims")
      .delete()
      .eq("manual_posting_id", input.postingId);

    if (claimDeleteError) {
      return {
        ok: false,
        message: `Could not release overtime claims: ${claimDeleteError.message}`,
      };
    }

    const notificationResult = await createOvertimeRemovedNotifications(
      supabase,
      claimRows.map((claim) => ({
        claimId: claim.id,
        employeeId: claim.employee_id,
        scheduleName: "Your",
        assignmentLabel: "posting",
        date: claim.assignment_date,
        scope: scopeFromRow(posting),
      })),
    );

    if (!notificationResult.ok) {
      console.error(notificationResult.message);
      notificationWarning = ` Notification was not sent: ${notificationResult.message}`;
    }
  }

  await resolveManualPostingNotices(supabase, input.postingId);

  const { error } = await supabase.from("manual_overtime_postings").delete().eq("id", input.postingId);

  if (error) {
    return {
      ok: false,
      message: `Could not delete overtime posting: ${error.message}`,
    };
  }

  revalidatePath("/overtime");
  revalidatePath("/notifications");
  if (claimRows.length) revalidatePath("/schedule");
  if ((posting as { sub_schedule_id?: string | null }).sub_schedule_id) {
    revalidatePath("/sub-schedules");
  }

  return {
    ok: true,
    message:
      (count ?? 0) > 0
        ? `Manual overtime posting deleted and released ${count} claim${count === 1 ? "" : "s"}.${notificationWarning}`
        : "Manual overtime posting deleted.",
  };
}

export async function loadMyOvertimeClaims(employeeId: string) {
  const session = await requireActionRole(["admin", "leader", "worker"]);
  if (!session || typeof employeeId !== "string" || !employeeId.trim()) {
    return { ok: false as const };
  }
  try {
    const claims = await measureLoader("overtime.future", session.role, () =>
      getFutureOvertimeClaimsForEmployee(employeeId, getCurrentDateKey(BUSINESS_TIME_ZONE), session),
    );
    return { ok: true as const, claims };
  } catch {
    return { ok: false as const };
  }
}

export async function claimOvertimePosting(input: ClaimOvertimePostingInput) {
  const session = await requireActionRole(["admin", "leader", "worker"]);
  return claimOvertimeForSession(session, input);
}

export async function releaseOvertimePosting(input: ReleaseOvertimePostingInput) {
  const session = await requireActionRole(["admin", "leader", "worker"]);
  return releaseOvertimeForSession(session, input);
}

export async function createMutualPosting(input: CreateMutualPostingInput) {
  return createMutualPostingForSession(await requireActionRole(["admin", "leader", "worker"]), input);
}

export async function applyToMutualPosting(input: ApplyToMutualPostingInput) {
  return applyToMutualPostingForSession(await requireActionRole(["admin", "leader", "worker"]), input);
}

export async function acceptMutualApplication(input: AcceptMutualApplicationInput) {
  return acceptMutualApplicationForSession(await requireActionRole(["admin", "leader", "worker"]), input);
}

export async function approveMutualPosting(input: ApproveMutualPostingInput) {
  return approveMutualPostingForSession(await requireActionRole(["admin", "leader"]), input);
}

export async function rejectMutualPosting(input: RejectMutualPostingInput) {
  return rejectMutualPostingForSession(await requireActionRole(["admin", "leader"]), input);
}

export async function withdrawMutualPosting(input: WithdrawMutualPostingInput) {
  return withdrawMutualPostingForSession(await requireActionRole(["admin", "leader", "worker"]), input);
}

export async function withdrawMutualApplication(input: WithdrawMutualApplicationInput) {
  return withdrawMutualApplicationForSession(await requireActionRole(["admin", "leader", "worker"]), input);
}

/** Saves the mutual rules for the caller's company/site/business area. */
export async function saveMutualSettings(input: SaveMutualSettingsInput) {
  const session = await requireActionRole(["admin"]);

  if (!session) {
    return {
      ok: false,
      message: "Only admins can change mutual settings.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Mutual settings are unavailable.",
    };
  }

  const sessionScope = getSessionScope(session);

  if (!sessionScope) {
    return {
      ok: false,
      message: "Your organizational scope is incomplete. Ask an admin to update your profile.",
    };
  }

  if (input.maxShiftsPerPosting !== null && input.maxShiftsPerPosting < 1) {
    return {
      ok: false,
      message: "Max shifts per posting must be at least 1, or blank for no limit.",
    };
  }

  if (input.postingHorizonMonths < 1) {
    return {
      ok: false,
      message: "The posting window must be at least 1 month.",
    };
  }

  const { error } = await supabase.from("mutual_settings").upsert(
    {
      ...toDatabaseScope(sessionScope),
      max_shifts_per_posting: input.maxShiftsPerPosting,
      posting_horizon_months: input.postingHorizonMonths,
      require_leader_approval: input.requireLeaderApproval,
    },
    { onConflict: "company_id,site_id,business_area_id" },
  );

  if (error) {
    return {
      ok: false,
      message: `Could not save mutual settings: ${error.message}`,
    };
  }

  revalidatePath("/mutuals");

  return {
    ok: true,
    message: "Mutual settings saved.",
  };
}

/**
 * Cancels an already-accepted mutual and restores the workers' original cell
 * values using the metadata captured when the swap was accepted.
 */
export async function cancelAcceptedMutual(input: CancelAcceptedMutualInput) {
  const session = await requireActionRole(["admin", "leader"]);

  if (!session) {
    return {
      ok: false,
      message: "Only admins or leaders can cancel accepted mutuals.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Mutuals are unavailable.",
    };
  }

  const postingResult = await supabase
    .from("mutual_shift_postings")
    .select("id, status, company_id, site_id, business_area_id")
    .eq("id", input.postingId)
    .maybeSingle();

  const posting = postingResult.data as ({ id: string; status: string } & ScopedDatabaseRow) | null;

  if (postingResult.error || !posting) {
    return {
      ok: false,
      message: "Could not find that mutual.",
    };
  }

  if (!canAccessScope(session, scopeFromRow(posting))) {
    return {
      ok: false,
      message: "You do not have permission to access that mutual.",
    };
  }

  if (posting.status !== "accepted") {
    return {
      ok: false,
      message: "Only accepted mutuals can be cancelled.",
    };
  }

  const mutualAssignmentsResult = await supabase
    .from("schedule_assignments")
    .select("employee_id, schedule_id, assignment_date, competency_id, time_code_id, notes, shift_kind, company_id, site_id, business_area_id")
    .like("notes", `MUT|posting:${input.postingId}|%`);

  if (mutualAssignmentsResult.error) {
    return {
      ok: false,
      message: `Could not load accepted mutual schedule rows: ${mutualAssignmentsResult.error.message}`,
    };
  }

  const mutualAssignments = ((mutualAssignmentsResult.data as Array<{
    employee_id: string;
    schedule_id: string | null;
    assignment_date: string;
    competency_id: string | null;
    time_code_id: string | null;
    notes: string | null;
    shift_kind: ShiftKind;
    company_id: string;
    site_id: string;
    business_area_id: string;
  }> | null) ?? []);

  const restoreRows = mutualAssignments.flatMap((row) => {
    const parsed = parseMutualAssignmentNote(row.notes);

    if (!parsed.originalCompetencyId && !parsed.originalTimeCodeId) {
      return [];
    }

    return [
      {
        employee_id: row.employee_id,
        schedule_id: row.schedule_id ?? parsed.targetScheduleId ?? "",
        assignment_date: row.assignment_date,
        competency_id: parsed.originalCompetencyId,
        time_code_id: parsed.originalTimeCodeId,
        notes: null,
        shift_kind: row.shift_kind,
        company_id: row.company_id,
        site_id: row.site_id,
        business_area_id: row.business_area_id,
      } satisfies MutualAssignmentRow,
    ];
  });

  const deleteRows = mutualAssignments.filter((row) => {
    const parsed = parseMutualAssignmentNote(row.notes);
    return !parsed.originalCompetencyId && !parsed.originalTimeCodeId;
  });

  if (restoreRows.length > 0) {
    const { error: restoreError } = await supabase.from("schedule_assignments").upsert(restoreRows, {
      onConflict: "schedule_id,employee_id,assignment_date",
    });

    if (restoreError) {
      return {
        ok: false,
        message: `Could not restore cancelled mutual schedule rows: ${restoreError.message}`,
      };
    }
  }

  if (deleteRows.length > 0) {
    for (const row of deleteRows) {
      const { error: deleteError } = await supabase
        .from("schedule_assignments")
        .delete()
        .eq("employee_id", row.employee_id)
        .eq("schedule_id", row.schedule_id ?? parseMutualAssignmentNote(row.notes).targetScheduleId ?? "")
        .eq("assignment_date", row.assignment_date)
        .like("notes", `MUT|posting:${input.postingId}|%`);

      if (deleteError) {
        return {
          ok: false,
          message: `Could not clear cancelled mutual schedule rows: ${deleteError.message}`,
        };
      }
    }
  }

  const { error } = await supabase
    .from("mutual_shift_postings")
    .update({ status: "cancelled" })
    .eq("id", input.postingId);

  if (error) {
    return {
      ok: false,
      message: `Could not cancel mutual: ${error.message}`,
    };
  }

  // The swap is undone, so nothing is awaiting anyone.
  await resolveMutualApprovalNotices(supabase, input.postingId);

  revalidatePath("/mutuals");
  revalidatePath("/mutals");
  revalidatePath("/schedule");
  revalidatePath("/schedule/print");

  return {
    ok: true,
    message: "Accepted mutual cancelled.",
  };
}

/** Persists add/edit/remove operations from the Personnel admin workspace. */
export async function savePersonnel(input: SavePersonnelInput) {
  const session = await requireActionRole(["admin", "leader"]);

  if (!session) {
    return {
      ok: false,
      message: "You do not have permission to manage personnel.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message:
        "Supabase is not configured yet. Personnel edits are available locally in this browser only.",
    };
  }

  const invalidEmployee = input.updates.find(
    (update) =>
      isBlank(update.firstName) ||
      isBlank(update.lastName) ||
      isBlank(update.email),
  );

  if (invalidEmployee) {
    return {
      ok: false,
      message: "Each employee needs a first name, last name, and email before saving.",
    };
  }

  const sessionScope = getSessionScope(session);

  if (!sessionScope) {
    return {
      ok: false,
      message: "Your organizational scope is incomplete. Ask an admin to update your profile.",
    };
  }

  const scheduleIds = Array.from(
    new Set(input.updates.map((update) => update.scheduleId).filter((scheduleId): scheduleId is string => Boolean(scheduleId))),
  );
  const competencyIds = Array.from(
    new Set(input.updates.flatMap((update) => update.competencyIds).filter(Boolean)),
  );
  const employeeIdsToUpdate = Array.from(new Set(input.updates.map((update) => update.employeeId).filter(Boolean)));
  const employeeIdsToDelete = Array.from(new Set(input.deletedEmployeeIds.filter(Boolean)));

  const [scheduleRowsResult, competencyRowsResult, existingEmployeeCompetenciesResult, deleteEmployeeRowsResult] = await Promise.all([
    scheduleIds.length > 0
      ? supabase
          .from("schedules")
          .select("id, company_id, site_id, business_area_id")
          .in("id", scheduleIds)
      : Promise.resolve({ data: [], error: null }),
    competencyIds.length > 0
      ? supabase
          .from("competencies")
          .select("id, company_id, site_id, business_area_id")
          .in("id", competencyIds)
      : Promise.resolve({ data: [], error: null }),
    employeeIdsToUpdate.length > 0
      ? supabase
          .from("employee_competencies")
          .select("employee_id, competency_id")
          .in("employee_id", employeeIdsToUpdate)
      : Promise.resolve({ data: [], error: null }),
    employeeIdsToDelete.length > 0
      ? supabase
          .from("employees")
          .select("id, company_id, site_id, business_area_id")
          .in("id", employeeIdsToDelete)
      : Promise.resolve({ data: [], error: null }),
  ]);

  const scheduleScopeRows = (scheduleRowsResult.data as Array<{ id: string } & ScopedDatabaseRow> | null) ?? [];
  const competencyScopeRows = (competencyRowsResult.data as Array<{ id: string } & ScopedDatabaseRow> | null) ?? [];
  const existingEmployeeCompetencyRows =
    (existingEmployeeCompetenciesResult.data as Array<{ employee_id: string; competency_id: string }> | null) ?? [];
  const deleteEmployeeScopeRows = (deleteEmployeeRowsResult.data as Array<{ id: string } & ScopedDatabaseRow> | null) ?? [];

  if (scheduleRowsResult.error || scheduleScopeRows.length !== scheduleIds.length) {
    return {
      ok: false,
      message: "Could not resolve one or more shifts for the personnel update.",
    };
  }

  if (competencyRowsResult.error || competencyScopeRows.length !== competencyIds.length) {
    return {
      ok: false,
      message: "Could not resolve one or more competencies for the personnel update.",
    };
  }

  if (existingEmployeeCompetenciesResult.error) {
    return {
      ok: false,
      message: "Could not load current employee competencies for cleanup.",
    };
  }

  if (deleteEmployeeRowsResult.error || deleteEmployeeScopeRows.length !== employeeIdsToDelete.length) {
    return {
      ok: false,
      message: "Could not resolve one or more employees selected for removal.",
    };
  }

  const scheduleScopeMap = new Map(scheduleScopeRows.map((row) => [row.id, scopeFromRow(row)]));
  const competencyScopeMap = new Map(competencyScopeRows.map((row) => [row.id, scopeFromRow(row)]));
  const existingCompetencyIdsByEmployee = existingEmployeeCompetencyRows.reduce<Record<string, string[]>>((map, row) => {
    map[row.employee_id] ??= [];
    map[row.employee_id].push(row.competency_id);
    return map;
  }, {});
  const removedCompetencyCleanup = input.updates.map<RemovedEmployeeCompetencyCleanup>((update) => {
    const nextCompetencyIds = new Set(update.competencyIds);

    return {
      employeeId: update.employeeId,
      removedCompetencyIds: (existingCompetencyIdsByEmployee[update.employeeId] ?? []).filter(
        (competencyId) => !nextCompetencyIds.has(competencyId),
      ),
    };
  });

  for (const scheduleScope of scheduleScopeMap.values()) {
    if (!canAccessScope(session, scheduleScope)) {
      return {
        ok: false,
        message: "You do not have permission to assign personnel to one or more selected shifts.",
      };
    }
  }

  for (const competencyScope of competencyScopeMap.values()) {
    if (!canAccessScope(session, competencyScope)) {
      return {
        ok: false,
        message: "You do not have permission to assign one or more selected competencies.",
      };
    }
  }

  for (const row of deleteEmployeeScopeRows) {
    if (!canAccessScope(session, scopeFromRow(row))) {
      return {
        ok: false,
        message: "You do not have permission to remove one or more selected employees.",
      };
    }
  }

  for (const update of input.updates) {
    const scheduleScope = update.scheduleId ? scheduleScopeMap.get(update.scheduleId) : sessionScope;

    if (!scheduleScope) {
      return {
        ok: false,
        message: "Could not resolve the organizational scope for one or more personnel rows.",
      };
    }

    for (const competencyId of update.competencyIds) {
      const competencyScope = competencyScopeMap.get(competencyId);

      if (
        !competencyScope ||
        competencyScope.companyId !== scheduleScope.companyId ||
        competencyScope.siteId !== scheduleScope.siteId ||
        competencyScope.businessAreaId !== scheduleScope.businessAreaId
      ) {
        return {
          ok: false,
          message: "Employees can only be assigned competencies from the same company, site, and business area as their shift.",
        };
      }
    }
  }

  const employeeRows = input.updates.map((update) => {
    const employeeScope = update.scheduleId ? scheduleScopeMap.get(update.scheduleId) ?? sessionScope : sessionScope;

    return {
      ...toDatabaseScope(employeeScope),
      id: update.employeeId,
      first_name: update.firstName.trim(),
      last_name: update.lastName.trim(),
      email: update.email.trim().toLowerCase() || null,
      role_title: update.role.trim() || "Operator",
      schedule_id: update.scheduleId || null,
      is_active: true,
    };
  });

  const employeeError =
    employeeRows.length > 0
      ? (
          await supabase.from("employees").upsert(employeeRows, {
            onConflict: "id",
          })
        ).error
      : null;

  if (employeeError) {
    return {
      ok: false,
      message: `Could not save personnel details: ${employeeError.message}`,
    };
  }

  const syncResults = await Promise.all(
    input.updates.map(async (update) => {
      const deleteResult = await supabase
        .from("employee_competencies")
        .delete()
        .eq("employee_id", update.employeeId);

      if (deleteResult.error) {
        return deleteResult;
      }

      if (update.competencyIds.length === 0) {
        return { error: null };
      }

      const employeeScope = update.scheduleId ? scheduleScopeMap.get(update.scheduleId) ?? sessionScope : sessionScope;

      return supabase.from("employee_competencies").insert(
        update.competencyIds.map((competencyId) => ({
          employee_id: update.employeeId,
          competency_id: competencyId,
          ...toDatabaseScope(employeeScope),
        })),
      );
    }),
  );

  const firstSyncError = syncResults.find((result) => result.error)?.error;

  if (firstSyncError) {
    return {
      ok: false,
      message: `Could not save employee competencies: ${firstSyncError.message}`,
    };
  }

  const removedCompetencyCleanupResult = await cleanupRemovedEmployeeCompetencyWork(
    supabase,
    removedCompetencyCleanup,
  );

  if (!removedCompetencyCleanupResult.ok) {
    return {
      ok: false,
      message: `Personnel competencies were saved, but cleanup failed: ${removedCompetencyCleanupResult.message}`,
    };
  }

  // Taking a post off someone clears their assignments on it, which can open a
  // gap without going through the schedule save sweep.
  if (removedCompetencyCleanupResult.removedAssignments > 0) {
    scheduleShortfallNotifications(supabase, removedCompetencyCleanupResult.touchedMonths, session);
  }

  if (employeeIdsToDelete.length > 0) {
    const clearResult = await clearEmployeeScheduleWork(supabase, employeeIdsToDelete);

    if (!clearResult.ok) {
      return {
        ok: false,
        message: `Could not clear scheduled work before removing employees: ${clearResult.message}`,
      };
    }

    const { error: deleteError } = await supabase
      .from("employees")
      .delete()
      .in("id", employeeIdsToDelete);

    if (deleteError) {
      return {
        ok: false,
        message: `Could not remove employees: ${deleteError.message}`,
      };
    }

    // The posts they were filling are open now: release the overtime that
    // depended on them and offer what their absence created.
    if (clearResult.months.length > 0) {
      const cleanupResult = await removeStaleOvertimeClaims(supabase, clearResult.months, session);

      if (!cleanupResult.ok) {
        console.error(`Overtime cleanup after removing employees failed: ${cleanupResult.message}`);
      }
    }
  }

  revalidatePath("/schedule");
  revalidatePath("/sub-schedules");
  revalidatePath("/overtime");
  revalidatePath("/metrics");
  revalidatePath("/notifications");
  revalidatePath("/personnel");

  const cleanupSummaryParts = [
    removedCompetencyCleanupResult.removedClaims > 0
      ? `${removedCompetencyCleanupResult.removedClaims} overtime claim${removedCompetencyCleanupResult.removedClaims === 1 ? "" : "s"}`
      : "",
    removedCompetencyCleanupResult.removedAssignments > 0
      ? `${removedCompetencyCleanupResult.removedAssignments} main schedule assignment${removedCompetencyCleanupResult.removedAssignments === 1 ? "" : "s"}`
      : "",
    removedCompetencyCleanupResult.removedSubScheduleAssignments > 0
      ? `${removedCompetencyCleanupResult.removedSubScheduleAssignments} sub-schedule assignment${removedCompetencyCleanupResult.removedSubScheduleAssignments === 1 ? "" : "s"}`
      : "",
  ].filter(Boolean);

  return {
    ok: true,
    message:
      cleanupSummaryParts.length > 0
        ? `Personnel changes saved to Supabase. Cleaned up ${cleanupSummaryParts.join(", ")} tied to removed competencies.`
        : "Personnel changes saved to Supabase.",
  };
}

/** Persists shift-pattern changes from the Shifts admin page. */
export async function saveSchedules(input: SaveSchedulesInput) {
  const session = await requireActionRole(["admin"]);

  if (!session) {
    return {
      ok: false,
      message: "Only admins can change shift definitions.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message:
        "Supabase is not configured yet. Schedule edits are available locally in this browser only.",
    };
  }

  const invalidSchedule = input.updates.find(
    (update) =>
      isBlank(update.name) ||
      !update.startDate ||
      !hasValidShiftPattern(update.dayShiftDays, update.nightShiftDays, update.offDays),
  );

  if (invalidSchedule) {
    return {
      ok: false,
      message: "Each shift needs a name, a start date, and at least one total worked/off day in the cycle.",
    };
  }

  const sessionScope = getSessionScope(session);

  if (!sessionScope) {
    return {
      ok: false,
      message: "Your organizational scope is incomplete. Ask an admin to update your profile.",
    };
  }

  const rows = input.updates.map((update) => ({
    id: update.scheduleId,
    name: update.name.trim(),
    start_date: update.startDate,
    day_shift_days: update.dayShiftDays,
    night_shift_days: update.nightShiftDays,
    off_days: update.offDays,
    is_active: update.isActive,
    ...toDatabaseScope(sessionScope),
  }));

  if (input.deletedScheduleIds.length > 0) {
    const deleteScopeResult = await supabase
      .from("schedules")
      .select("id, company_id, site_id, business_area_id")
      .in("id", input.deletedScheduleIds);

    const deleteScopeRows = (deleteScopeResult.data as Array<{ id: string } & ScopedDatabaseRow> | null) ?? [];

    if (deleteScopeResult.error || deleteScopeRows.length !== input.deletedScheduleIds.length) {
      return {
        ok: false,
        message: "Could not resolve one or more shifts selected for removal.",
      };
    }

    if (deleteScopeRows.some((row) => !canAccessScope(session, scopeFromRow(row)))) {
      return {
        ok: false,
        message: "You do not have permission to remove one or more selected shifts.",
      };
    }
  }

  const error =
    rows.length > 0
      ? (
          await supabase.from("schedules").upsert(rows, {
            onConflict: "id",
          })
        ).error
      : null;

  if (error) {
    return {
      ok: false,
      message: `Could not save schedules: ${error.message}`,
    };
  }

  if (input.deletedScheduleIds.length > 0) {
    const { error: deleteError } = await supabase
      .from("schedules")
      .delete()
      .in("id", input.deletedScheduleIds);

    if (deleteError) {
      return {
        ok: false,
        message: `Could not remove schedules: ${deleteError.message}`,
      };
    }
  }

  revalidatePath("/schedule");
  revalidatePath("/personnel");
  revalidatePath("/schedules");
  revalidatePath("/competencies");
  revalidatePath("/overtime");

  return {
    ok: true,
    message: "Shift changes saved to Supabase.",
  };
}

/** Persists competency catalog changes from the Competencies admin page. */
export async function saveCompetencies(input: SaveCompetenciesInput) {
  const session = await requireActionRole(["admin"]);

  if (!session) {
    return {
      ok: false,
      message: "Only admins can change competencies.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message:
        "Supabase is not configured yet. Competency edits are available locally in this browser only.",
    };
  }

  const invalidCompetency = input.updates.find(
    (update) =>
      isBlank(update.code) ||
      update.code.trim().length > 5 ||
      isBlank(update.label) ||
      !Number.isInteger(update.requiredStaff) ||
      update.requiredStaff < 1,
  );

  if (invalidCompetency) {
    return {
      ok: false,
      message: "Each competency needs a code of 5 characters or fewer, a label, and at least 1 required staff.",
    };
  }

  const sessionScope = getSessionScope(session);

  if (!sessionScope) {
    return {
      ok: false,
      message: "Your organizational scope is incomplete. Ask an admin to update your profile.",
    };
  }

  const rows = input.updates.map((update) => ({
    id: update.competencyId,
    code: update.code.trim(),
    label: update.label.trim(),
    color_token: update.colorToken,
    required_staff: update.requiredStaff,
    ...toDatabaseScope(sessionScope),
  }));

  if (input.deletedCompetencyIds.length > 0) {
    const deleteScopeResult = await supabase
      .from("competencies")
      .select("id, company_id, site_id, business_area_id")
      .in("id", input.deletedCompetencyIds);

    const deleteScopeRows = (deleteScopeResult.data as Array<{ id: string } & ScopedDatabaseRow> | null) ?? [];

    if (deleteScopeResult.error || deleteScopeRows.length !== input.deletedCompetencyIds.length) {
      return {
        ok: false,
        message: "Could not resolve one or more competencies selected for removal.",
      };
    }

    if (deleteScopeRows.some((row) => !canAccessScope(session, scopeFromRow(row)))) {
      return {
        ok: false,
        message: "You do not have permission to remove one or more selected competencies.",
      };
    }
  }

  const error =
    rows.length > 0
      ? (
          await supabase.from("competencies").upsert(rows, {
            onConflict: "id",
          })
        ).error
      : null;

  if (error) {
    return {
      ok: false,
      message: `Could not save competencies: ${error.message}`,
    };
  }

  if (input.deletedCompetencyIds.length > 0) {
    const { error: deleteError } = await supabase
      .from("competencies")
      .delete()
      .in("id", input.deletedCompetencyIds);

    if (deleteError) {
      return {
        ok: false,
        message: `Could not remove competencies: ${deleteError.message}`,
      };
    }
  }

  revalidatePath("/schedule");
  revalidatePath("/personnel");
  revalidatePath("/competencies");
  revalidatePath("/overtime");

  return {
    ok: true,
    message: "Competency changes saved to Supabase.",
  };
}

/** Persists the catalog of event/overlay schedules that project codes like CO1. */
export async function saveSubSchedules(input: SaveSubSchedulesInput) {
  const session = await requireActionRole(["admin", "leader"]);

  if (!session) {
    return {
      ok: false,
      message: "Only admins or leaders can change sub-schedules.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Sub-schedules are unavailable.",
    };
  }

  const invalidSubSchedule = input.updates.find(
    (update) => isBlank(update.name) || isBlank(update.summaryTimeCodeId),
  );

  if (invalidSubSchedule) {
    return {
      ok: false,
      message: "Each sub-schedule needs a name and a summary time code.",
    };
  }

  const sessionScope = getSessionScope(session);

  if (!sessionScope) {
    return {
      ok: false,
      message: "Your organizational scope is incomplete. Ask an admin to update your profile.",
    };
  }

  const summaryTimeCodeIds = Array.from(new Set(input.updates.map((update) => update.summaryTimeCodeId)));
  const timeCodeRowsResult = await supabase
    .from("time_codes")
    .select("id, usage_mode, company_id, site_id, business_area_id")
    .in("id", summaryTimeCodeIds);

  const timeCodeRows = ((timeCodeRowsResult.data as Array<{
    id: string;
    usage_mode: "manual" | "projected_only" | "both";
  } & ScopedDatabaseRow> | null) ?? []);

  if (timeCodeRowsResult.error || timeCodeRows.length !== summaryTimeCodeIds.length) {
    return {
      ok: false,
      message: "Could not resolve one or more selected summary time codes.",
    };
  }

  for (const row of timeCodeRows) {
    if (!canAccessScope(session, scopeFromRow(row))) {
      return {
        ok: false,
        message: "You do not have permission to use one or more selected summary time codes.",
      };
    }

    if (row.usage_mode === "manual") {
      return {
        ok: false,
        message: "Sub-schedules must use a projected or dual-use summary time code.",
      };
    }
  }

  const rows = input.updates.map((update) => ({
    id: update.subScheduleId,
    name: update.name.trim(),
    summary_time_code_id: update.summaryTimeCodeId,
    is_archived: update.isArchived,
    carry_workers_across_months: update.carryWorkersAcrossMonths,
    ...toDatabaseScope(sessionScope),
  }));

  const error =
    rows.length > 0
      ? (
          await supabase.from("sub_schedules").upsert(rows, {
            onConflict: "id",
          })
        ).error
      : null;

  if (error) {
    return {
      ok: false,
      message: `Could not save sub-schedules: ${error.message}`,
    };
  }

  revalidatePath("/sub-schedules");
  revalidatePath("/schedule");
  revalidatePath("/schedule/print");
  revalidatePath("/metrics");

  return {
    ok: true,
    message: "Sub-schedule changes saved to Supabase.",
  };
}

/** Deletes a sub-schedule and its projected assignments/allowed competencies. */
export async function deleteSubSchedule(input: DeleteSubScheduleInput) {
  const session = await requireActionRole(["admin", "leader"]);

  if (!session) {
    return {
      ok: false,
      message: "Only admins or leaders can delete sub-schedules.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Sub-schedules are unavailable.",
    };
  }

  const subScheduleResult = await supabase
    .from("sub_schedules")
    .select("id, company_id, site_id, business_area_id")
    .eq("id", input.subScheduleId)
    .maybeSingle();

  const subSchedule = subScheduleResult.data as ({ id: string } & ScopedDatabaseRow) | null;

  if (subScheduleResult.error || !subSchedule) {
    return {
      ok: false,
      message: "Could not resolve the selected sub-schedule.",
    };
  }

  if (!canAccessScope(session, scopeFromRow(subSchedule))) {
    return {
      ok: false,
      message: "You do not have permission to delete that sub-schedule.",
    };
  }

  const { error } = await supabase
    .from("sub_schedules")
    .delete()
    .eq("id", input.subScheduleId);

  if (error) {
    return {
      ok: false,
      message: `Could not delete sub-schedule: ${error.message}`,
    };
  }

  revalidatePath("/sub-schedules");
  revalidatePath("/schedule");
  revalidatePath("/schedule/print");
  revalidatePath("/metrics");
  revalidatePath("/overtime");

  return {
    ok: true,
    message: "Sub-schedule deleted.",
  };
}

/** Persists the competency set allowed inside one selected main schedule. */
export async function saveScheduleCompetencies(input: SaveScheduleCompetenciesInput) {
  const session = await requireActionRole(["admin"]);

  if (!session) {
    return {
      ok: false,
      message: "Only admins can change main schedule competencies.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Main schedule competencies are unavailable.",
    };
  }

  const scheduleResult = await supabase
    .from("schedules")
    .select("id, company_id, site_id, business_area_id")
    .eq("id", input.scheduleId)
    .maybeSingle();

  const schedule = scheduleResult.data as ({ id: string } & ScopedDatabaseRow) | null;

  if (scheduleResult.error || !schedule) {
    return {
      ok: false,
      message: "Could not resolve the selected main schedule.",
    };
  }

  if (!canAccessScope(session, scopeFromRow(schedule))) {
    return {
      ok: false,
      message: "You do not have permission to edit that main schedule.",
    };
  }

  const competencyIds = Array.from(new Set(input.competencyIds.filter(Boolean)));
  const competencyRowsResult =
    competencyIds.length > 0
      ? await supabase
          .from("competencies")
          .select("id, company_id, site_id, business_area_id")
          .in("id", competencyIds)
      : { data: [], error: null };

  const competencyRows = (competencyRowsResult.data as Array<{ id: string } & ScopedDatabaseRow> | null) ?? [];

  if (competencyRowsResult.error || competencyRows.length !== competencyIds.length) {
    return {
      ok: false,
      message: "Could not resolve one or more selected competencies.",
    };
  }

  const scheduleScope = scopeFromRow(schedule);

  for (const row of competencyRows) {
    const competencyScope = scopeFromRow(row);

    if (
      competencyScope.companyId !== scheduleScope.companyId ||
      competencyScope.siteId !== scheduleScope.siteId ||
      competencyScope.businessAreaId !== scheduleScope.businessAreaId
    ) {
      return {
        ok: false,
        message: "Schedule competencies must come from the same company, site, and business area as the schedule.",
      };
    }
  }

  const { error: deleteError } = await supabase
    .from("schedule_competencies")
    .delete()
    .eq("schedule_id", input.scheduleId);

  if (deleteError) {
    return {
      ok: false,
      message: `Could not clear existing schedule competencies: ${deleteError.message}`,
    };
  }

  if (competencyIds.length > 0) {
    const { error: insertError } = await supabase.from("schedule_competencies").insert(
      competencyIds.map((competencyId) => ({
        schedule_id: input.scheduleId,
        competency_id: competencyId,
        ...toDatabaseScope(scheduleScope),
      })),
    );

    if (insertError) {
      return {
        ok: false,
        message: `Could not save schedule competencies: ${insertError.message}`,
      };
    }
  }

  revalidatePath("/schedule");
  revalidatePath("/competencies");
  revalidatePath("/overtime");

  return {
    ok: true,
    message: "Main schedule competencies saved to Supabase.",
  };
}

/** Persists the competency set allowed inside one selected sub-schedule. */
export async function saveSubScheduleCompetencies(input: SaveSubScheduleCompetenciesInput) {
  const session = await requireActionRole(["admin", "leader"]);

  if (!session) {
    return {
      ok: false,
      message: "Only admins or leaders can change sub-schedule competencies.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Sub-schedule competencies are unavailable.",
    };
  }

  const subScheduleResult = await supabase
    .from("sub_schedules")
    .select("id, is_archived, company_id, site_id, business_area_id")
    .eq("id", input.subScheduleId)
    .maybeSingle();

  const subSchedule = subScheduleResult.data as ({ id: string; is_archived: boolean } & ScopedDatabaseRow) | null;

  if (subScheduleResult.error || !subSchedule) {
    return {
      ok: false,
      message: "Could not resolve the selected sub-schedule.",
    };
  }

  if (!canAccessScope(session, scopeFromRow(subSchedule))) {
    return {
      ok: false,
      message: "You do not have permission to edit that sub-schedule.",
    };
  }

  if (subSchedule.is_archived) {
    return {
      ok: false,
      message: "Archived sub-schedules are read-only.",
    };
  }

  const competencyIds = Array.from(new Set(input.competencyIds.filter(Boolean)));
  const competencyRowsResult =
    competencyIds.length > 0
      ? await supabase
          .from("competencies")
          .select("id, company_id, site_id, business_area_id")
          .in("id", competencyIds)
      : { data: [], error: null };

  const competencyRows = (competencyRowsResult.data as Array<{ id: string } & ScopedDatabaseRow> | null) ?? [];

  if (competencyRowsResult.error || competencyRows.length !== competencyIds.length) {
    return {
      ok: false,
      message: "Could not resolve one or more selected competencies.",
    };
  }

  const subScheduleScope = scopeFromRow(subSchedule);

  for (const row of competencyRows) {
    const competencyScope = scopeFromRow(row);

    if (
      competencyScope.companyId !== subScheduleScope.companyId ||
      competencyScope.siteId !== subScheduleScope.siteId ||
      competencyScope.businessAreaId !== subScheduleScope.businessAreaId
    ) {
      return {
        ok: false,
        message: "Sub-schedule competencies must come from the same company, site, and business area as the sub-schedule.",
      };
    }
  }

  const { error: deleteError } = await supabase
    .from("sub_schedule_competencies")
    .delete()
    .eq("sub_schedule_id", input.subScheduleId);

  if (deleteError) {
    return {
      ok: false,
      message: `Could not clear existing sub-schedule competencies: ${deleteError.message}`,
    };
  }

  if (competencyIds.length > 0) {
    const { error: insertError } = await supabase.from("sub_schedule_competencies").insert(
      competencyIds.map((competencyId) => ({
        sub_schedule_id: input.subScheduleId,
        competency_id: competencyId,
        ...toDatabaseScope(subScheduleScope),
      })),
    );

    if (insertError) {
      return {
        ok: false,
        message: `Could not save sub-schedule competencies: ${insertError.message}`,
      };
    }
  }

  revalidatePath("/competencies");
  revalidatePath("/sub-schedules");
  revalidatePath("/overtime");

  return {
    ok: true,
    message: "Sub-schedule competencies saved to Supabase.",
  };
}

/** Persists the worker roster that a sub-schedule carries across months. */
export async function saveSubScheduleMembers(input: SaveSubScheduleMembersInput) {
  const session = await requireActionRole(["admin", "leader"]);

  if (!session) {
    return {
      ok: false,
      message: "Only admins or leaders can change sub-schedule workers.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Sub-schedule workers are unavailable.",
    };
  }

  const subScheduleResult = await supabase
    .from("sub_schedules")
    .select("id, is_archived, company_id, site_id, business_area_id")
    .eq("id", input.subScheduleId)
    .maybeSingle();

  const subSchedule = subScheduleResult.data as ({ id: string; is_archived: boolean } & ScopedDatabaseRow) | null;

  if (subScheduleResult.error || !subSchedule) {
    return {
      ok: false,
      message: "Could not resolve the selected sub-schedule.",
    };
  }

  if (!canAccessScope(session, scopeFromRow(subSchedule))) {
    return {
      ok: false,
      message: "You do not have permission to edit that sub-schedule.",
    };
  }

  if (subSchedule.is_archived) {
    return {
      ok: false,
      message: "Archived sub-schedules are read-only.",
    };
  }

  const employeeIds = Array.from(new Set(input.employeeIds.filter(Boolean)));
  const employeeRowsResult =
    employeeIds.length > 0
      ? await supabase
          .from("employees")
          .select("id, company_id, site_id, business_area_id")
          .in("id", employeeIds)
      : { data: [], error: null };

  const employeeRows = (employeeRowsResult.data as Array<{ id: string } & ScopedDatabaseRow> | null) ?? [];

  if (employeeRowsResult.error || employeeRows.length !== employeeIds.length) {
    return {
      ok: false,
      message: "Could not resolve one or more selected workers.",
    };
  }

  for (const row of employeeRows) {
    if (!canAccessScope(session, scopeFromRow(row))) {
      return {
        ok: false,
        message: "You do not have permission to add one or more of those workers.",
      };
    }
  }

  const subScheduleScope = scopeFromRow(subSchedule);

  const { error: deleteError } = await supabase
    .from("sub_schedule_members")
    .delete()
    .eq("sub_schedule_id", input.subScheduleId);

  if (deleteError) {
    return {
      ok: false,
      message: `Could not clear existing sub-schedule workers: ${deleteError.message}`,
    };
  }

  if (employeeIds.length > 0) {
    const { error: insertError } = await supabase.from("sub_schedule_members").insert(
      employeeIds.map((employeeId) => ({
        sub_schedule_id: input.subScheduleId,
        employee_id: employeeId,
        ...toDatabaseScope(subScheduleScope),
      })),
    );

    if (insertError) {
      return {
        ok: false,
        message: `Could not save sub-schedule workers: ${insertError.message}`,
      };
    }
  }

  revalidatePath("/sub-schedules");

  return {
    ok: true,
    message: "Sub-schedule workers saved.",
  };
}

/** Saves one month of detailed staffing inside a selected sub-schedule. */
export async function saveSubScheduleAssignments(input: SaveSubScheduleAssignmentsInput) {
  const session = await requireActionRole(["admin", "leader"]);

  if (!session) {
    return {
      ok: false,
      message: "Only admins or leaders can change sub-schedule assignments.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Sub-schedule assignments are unavailable.",
    };
  }

  const sessionScope = getSessionScope(session);

  if (!sessionScope) {
    return {
      ok: false,
      message: "Your organizational scope is incomplete. Ask an admin to update your profile.",
    };
  }

  const subScheduleResult = await supabase
    .from("sub_schedules")
    .select("id, is_archived, company_id, site_id, business_area_id")
    .eq("id", input.subScheduleId)
    .maybeSingle();

  const subSchedule = subScheduleResult.data as ({ id: string; is_archived: boolean } & ScopedDatabaseRow) | null;

  if (subScheduleResult.error || !subSchedule) {
    return {
      ok: false,
      message: "Could not resolve the selected sub-schedule.",
    };
  }

  if (!canAccessScope(session, scopeFromRow(subSchedule))) {
    return {
      ok: false,
      message: "You do not have permission to edit that sub-schedule.",
    };
  }

  if (subSchedule.is_archived) {
    return {
      ok: false,
      message: "Archived sub-schedules are read-only.",
    };
  }

  const employeeIds = Array.from(new Set(input.updates.map((update) => update.employeeId).filter(Boolean)));
  const competencyIds = Array.from(
    new Set(input.updates.map((update) => update.competencyId).filter((competencyId): competencyId is string => Boolean(competencyId))),
  );
  const timeCodeIds = Array.from(
    new Set(input.updates.map((update) => update.timeCodeId).filter((timeCodeId): timeCodeId is string => Boolean(timeCodeId))),
  );

  const [employeeRowsResult, competencyRowsResult, timeCodeRowsResult, subScheduleCompetencyRowsResult] = await Promise.all([
    employeeIds.length > 0
      ? supabase
          .from("employees")
          .select("id, company_id, site_id, business_area_id")
          .in("id", employeeIds)
      : Promise.resolve({ data: [], error: null }),
    competencyIds.length > 0
      ? supabase
          .from("competencies")
          .select("id, company_id, site_id, business_area_id")
          .in("id", competencyIds)
      : Promise.resolve({ data: [], error: null }),
    timeCodeIds.length > 0
      ? supabase
          .from("time_codes")
          .select("id, usage_mode, company_id, site_id, business_area_id")
          .in("id", timeCodeIds)
      : Promise.resolve({ data: [], error: null }),
    supabase
      .from("sub_schedule_competencies")
      .select("competency_id")
      .eq("sub_schedule_id", input.subScheduleId),
  ]);

  const employeeRows = (employeeRowsResult.data as Array<{ id: string } & ScopedDatabaseRow> | null) ?? [];
  const competencyRows = (competencyRowsResult.data as Array<{ id: string } & ScopedDatabaseRow> | null) ?? [];
  const timeCodeRows =
    (timeCodeRowsResult.data as Array<{ id: string; usage_mode: string | null } & ScopedDatabaseRow> | null) ?? [];

  if (employeeRowsResult.error || employeeRows.length !== employeeIds.length) {
    return {
      ok: false,
      message: "Could not resolve one or more selected employees.",
    };
  }

  if (competencyRowsResult.error || competencyRows.length !== competencyIds.length) {
    return {
      ok: false,
      message: "Could not resolve one or more selected competencies.",
    };
  }

  if (timeCodeRowsResult.error || timeCodeRows.length !== timeCodeIds.length) {
    return {
      ok: false,
      message: "Could not resolve one or more selected time codes.",
    };
  }

  if (subScheduleCompetencyRowsResult.error) {
    return {
      ok: false,
      message: "Could not resolve the allowed competencies for this sub-schedule.",
    };
  }

  const subScheduleScope = scopeFromRow(subSchedule);
  const employeeScopeMap = new Map(employeeRows.map((row) => [row.id, scopeFromRow(row)]));
  const competencyScopeMap = new Map(competencyRows.map((row) => [row.id, scopeFromRow(row)]));
  const timeCodeRowsById = new Map(timeCodeRows.map((row) => [row.id, row]));
  const allowedCompetencyIds = new Set(
    (((subScheduleCompetencyRowsResult.data as Array<{ competency_id: string }> | null) ?? []).map(
      (row) => row.competency_id,
    )),
  );

  for (const employeeScope of employeeScopeMap.values()) {
    if (
      employeeScope.companyId !== subScheduleScope.companyId ||
      employeeScope.siteId !== subScheduleScope.siteId ||
      employeeScope.businessAreaId !== subScheduleScope.businessAreaId
    ) {
      return {
        ok: false,
        message: "Sub-schedule employees must be in the same company, site, and business area as the sub-schedule.",
      };
    }
  }

  for (const competencyScope of competencyScopeMap.values()) {
    if (
      competencyScope.companyId !== subScheduleScope.companyId ||
      competencyScope.siteId !== subScheduleScope.siteId ||
      competencyScope.businessAreaId !== subScheduleScope.businessAreaId
    ) {
      return {
        ok: false,
        message: "Sub-schedule posts must come from the same company, site, and business area as the sub-schedule.",
      };
    }
  }

  for (const timeCodeRow of timeCodeRowsById.values()) {
    const timeCodeScope = scopeFromRow(timeCodeRow);

    if (
      timeCodeScope.companyId !== subScheduleScope.companyId ||
      timeCodeScope.siteId !== subScheduleScope.siteId ||
      timeCodeScope.businessAreaId !== subScheduleScope.businessAreaId
    ) {
      return {
        ok: false,
        message: "Sub-schedule time codes must come from the same company, site, and business area as the sub-schedule.",
      };
    }

    if (timeCodeRow.usage_mode === "projected_only") {
      return {
        ok: false,
        message: "Projected-only event codes cannot be entered directly inside sub-schedule cells.",
      };
    }
  }

  for (const update of input.updates) {
    if (update.competencyId && update.timeCodeId) {
      return {
        ok: false,
        message: "Each sub-schedule cell can hold either a post or a time code, not both.",
      };
    }

    if (update.competencyId && !allowedCompetencyIds.has(update.competencyId)) {
      return {
        ok: false,
        message: "That competency is not assigned to the selected sub-schedule.",
      };
    }
  }

  const rowsToUpsert = input.updates
    .filter(
      (update) =>
        update.competencyId ||
        update.timeCodeId ||
        (update.notes?.trim().length ?? 0) > 0,
    )
    .map((update) => ({
      id: update.subScheduleAssignmentId,
      sub_schedule_id: input.subScheduleId,
      employee_id: update.employeeId,
      assignment_date: update.date,
      competency_id: update.competencyId,
      time_code_id: update.timeCodeId,
      notes: update.notes?.trim() ? update.notes.trim() : null,
      ...toDatabaseScope(subScheduleScope),
    }));

  const rowsToDelete = input.updates
    .filter(
      (update) =>
        !update.competencyId &&
        !update.timeCodeId &&
        !(update.notes?.trim().length ?? 0),
    )
    .map((update) => ({
      sub_schedule_id: input.subScheduleId,
      employee_id: update.employeeId,
      assignment_date: update.date,
    }));

  if (rowsToUpsert.length > 0) {
    const conflictingSubScheduleDeletes = await Promise.all(
      rowsToUpsert.map((row) =>
        supabase
          .from("sub_schedule_assignments")
          .delete()
          .eq("employee_id", row.employee_id)
          .eq("assignment_date", row.assignment_date)
          .neq("sub_schedule_id", input.subScheduleId),
      ),
    );

    const conflictingSubScheduleError = conflictingSubScheduleDeletes.find((result) => result.error)?.error;

    if (conflictingSubScheduleError) {
      return {
        ok: false,
        message: `Could not clear conflicting sub-schedule work: ${conflictingSubScheduleError.message}`,
      };
    }

    const conflictingScheduleReads = await Promise.all(
      rowsToUpsert.map((row) =>
        supabase
          .from("schedule_assignments")
          .select("employee_id, schedule_id, assignment_date, notes")
          .eq("employee_id", row.employee_id)
          .eq("assignment_date", row.assignment_date),
      ),
    );

    const conflictingScheduleReadError = conflictingScheduleReads.find((result) => result.error)?.error;

    if (conflictingScheduleReadError) {
      return {
        ok: false,
        message: `Could not check conflicting main-schedule work: ${conflictingScheduleReadError.message}`,
      };
    }

    const conflictingScheduleRows = conflictingScheduleReads.flatMap(
      (result) =>
        ((result.data as Array<{
          employee_id: string;
          schedule_id: string | null;
          assignment_date: string;
          notes: string | null;
        }> | null) ?? []),
    );
    const protectedScheduleConflict = conflictingScheduleRows.find(
      (row) =>
        isMutualGeneratedAssignment(row.notes) ||
        isOvertimeGeneratedAssignment(row.notes) ||
        isTemporaryLoanAssignment(row.notes),
    );

    if (protectedScheduleConflict) {
      return {
        ok: false,
        message:
          "That sub-schedule change conflicts with protected main-schedule work. Cancel the mutual, overtime, or temporary loan assignment first.",
      };
    }

    const conflictingScheduleDeletes = await Promise.all(
      conflictingScheduleRows.map((row) => {
        let query = supabase
          .from("schedule_assignments")
          .delete()
          .eq("employee_id", row.employee_id)
          .eq("assignment_date", row.assignment_date);

        query = row.schedule_id ? query.eq("schedule_id", row.schedule_id) : query.is("schedule_id", null);

        return query;
      }),
    );

    const conflictingScheduleError = conflictingScheduleDeletes.find((result) => result.error)?.error;

    if (conflictingScheduleError) {
      return {
        ok: false,
        message: `Could not clear conflicting main-schedule work: ${conflictingScheduleError.message}`,
      };
    }

    const { error: upsertError } = await supabase.from("sub_schedule_assignments").upsert(rowsToUpsert, {
      onConflict: "sub_schedule_id,employee_id,assignment_date",
    });

    if (upsertError) {
      return {
        ok: false,
        message: `Could not save sub-schedule assignments: ${upsertError.message}`,
      };
    }
  }

  if (rowsToDelete.length > 0) {
    const deleteResults = await Promise.all(
      rowsToDelete.map((row) =>
        supabase
          .from("sub_schedule_assignments")
          .delete()
          .eq("sub_schedule_id", row.sub_schedule_id)
          .eq("employee_id", row.employee_id)
          .eq("assignment_date", row.assignment_date),
      ),
    );

    const deleteError = deleteResults.find((result) => result.error)?.error;

    if (deleteError) {
      return {
        ok: false,
        message: `Could not clear sub-schedule assignments: ${deleteError.message}`,
      };
    }
  }

  revalidatePath("/sub-schedules");
  revalidatePath("/schedule");
  revalidatePath("/schedule/print");
  revalidatePath("/metrics");

  return {
    ok: true,
    message: "Sub-schedule assignments saved to Supabase.",
  };
}

/** Persists time-code reference data changes from the Time Codes admin page. */
export async function saveTimeCodes(input: SaveTimeCodesInput) {
  const session = await requireActionRole(["admin"]);

  if (!session) {
    return {
      ok: false,
      message: "Only admins can change time codes.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message:
        "Supabase is not configured yet. Time code edits are available locally in this browser only.",
    };
  }

  const invalidTimeCode = input.updates.find(
    (update) =>
      isBlank(update.code) ||
      isBlank(update.label) ||
      update.code.trim().length > 5,
  );

  if (invalidTimeCode) {
    return {
      ok: false,
      message: "Each time code needs a code of 5 characters or fewer and a label.",
    };
  }

  const sessionScope = getSessionScope(session);

  if (!sessionScope) {
    return {
      ok: false,
      message: "Your organizational scope is incomplete. Ask an admin to update your profile.",
    };
  }

  const rows = input.updates.map((update) => ({
    id: update.timeCodeId,
    code: update.code.trim(),
    label: update.label.trim(),
    color_token: update.colorToken,
    usage_mode: update.usageMode,
    work_status: update.workStatus,
    ...toDatabaseScope(sessionScope),
  }));

  const manualSummaryTimeCodeIds = input.updates
    .filter((update) => update.usageMode === "manual")
    .map((update) => update.timeCodeId);

  if (manualSummaryTimeCodeIds.length > 0) {
    const subScheduleUsageResult = await supabase
      .from("sub_schedules")
      .select("id")
      .in("summary_time_code_id", manualSummaryTimeCodeIds)
      .limit(1);

    if ((subScheduleUsageResult.data as Array<{ id: string }> | null)?.length) {
      return {
        ok: false,
        message: "A sub-schedule summary code cannot be switched to manual-only.",
      };
    }
  }

  if (input.deletedTimeCodeIds.length > 0) {
    const deleteScopeResult = await supabase
      .from("time_codes")
      .select("id, company_id, site_id, business_area_id")
      .in("id", input.deletedTimeCodeIds);

    const deleteScopeRows = (deleteScopeResult.data as Array<{ id: string } & ScopedDatabaseRow> | null) ?? [];

    if (deleteScopeResult.error || deleteScopeRows.length !== input.deletedTimeCodeIds.length) {
      return {
        ok: false,
        message: "Could not resolve one or more time codes selected for removal.",
      };
    }

    if (deleteScopeRows.some((row) => !canAccessScope(session, scopeFromRow(row)))) {
      return {
        ok: false,
        message: "You do not have permission to remove one or more selected time codes.",
      };
    }
  }

  const error =
    rows.length > 0
      ? (
          await supabase.from("time_codes").upsert(rows, {
            onConflict: "id",
          })
        ).error
      : null;

  if (error) {
    return {
      ok: false,
      message: `Could not save time codes: ${error.message}`,
    };
  }

  if (input.deletedTimeCodeIds.length > 0) {
    const { error: deleteError } = await supabase
      .from("time_codes")
      .delete()
      .in("id", input.deletedTimeCodeIds);

    if (deleteError) {
      return {
        ok: false,
        message: `Could not remove time codes: ${deleteError.message}`,
      };
    }
  }

  revalidatePath("/schedule");
  revalidatePath("/time-codes");
  revalidatePath("/overtime");

  return {
    ok: true,
    message: "Time code changes saved to Supabase.",
  };
}

/**
 * Mutes or unmutes one notification type for the signed-in user's email.
 *
 * The employee is taken from the session and never from the request: these are
 * personal preferences, and accepting an id here would let anyone silence
 * anyone else's alerts.
 */
export async function setNotificationEmailPreference(input: {
  notificationType: string;
  subscribed: boolean;
}) {
  const session = await requireActionRole(["admin", "leader", "worker"]);

  if (!session) {
    return { ok: false, message: "Sign in to change your notification settings." };
  }

  if (!session.employeeId) {
    return {
      ok: false,
      message: "Your account is not linked to an employee record yet, so there is nothing to notify.",
    };
  }

  if (!EMAILED_NOTIFICATION_TYPES.some((type) => type.value === input.notificationType)) {
    return { ok: false, message: "That notification type does not send email." };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return { ok: false, message: "Supabase is not configured yet. Notification settings are unavailable." };
  }

  // A row means "email me this"; no row means no email, which is where
  // everyone starts.
  const { error } = input.subscribed
    ? await supabase
        .from("notification_email_subscriptions")
        .upsert(
          { employee_id: session.employeeId, notification_type: input.notificationType },
          { onConflict: "employee_id,notification_type", ignoreDuplicates: true },
        )
    : await supabase
        .from("notification_email_subscriptions")
        .delete()
        .eq("employee_id", session.employeeId)
        .eq("notification_type", input.notificationType);

  if (error) {
    return { ok: false, message: `Could not save your notification settings: ${error.message}` };
  }

  revalidatePath("/notifications/settings");

  return { ok: true, message: "Notification settings saved." };
}

/** A confirmation link is short-lived; the address is only a preference. */
const NOTIFICATION_ADDRESS_TOKEN_HOURS = 24;

/** Long enough that the action cannot be used to mail someone repeatedly. */
const NOTIFICATION_ADDRESS_RESEND_SECONDS = 60;

function hashNotificationAddressToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Asks to receive notifications somewhere else.
 *
 * Nothing changes until the new address confirms itself: the row is written
 * unverified and mail keeps going where it already did. The employee comes
 * from the session, never the request, so this can only ever change the
 * caller's own address.
 */
export async function requestNotificationEmailChange(email: string) {
  const session = await requireActionRole(["admin", "leader", "worker"]);

  if (!session?.employeeId) {
    return { ok: false, message: "Your account is not linked to an employee record." };
  }

  const normalized = normalizeNotificationEmail(email);

  if (!normalized || !isPlausibleEmail(normalized)) {
    return { ok: false, message: "Enter a valid email address." };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return { ok: false, message: "Supabase is not configured yet. Notification settings are unavailable." };
  }

  const current = await getNotificationEmailSettings(session);

  if (current?.email === normalized && current.source === "chosen") {
    return { ok: false, message: "Notifications already go to that address." };
  }

  const existing = (await readNotificationEmailOverrides([session.employeeId])).get(session.employeeId);

  // A token always expires a fixed time after it was issued, so how far off
  // expiry is says how recently the last one went out.
  const issuedSecondsAgo = existing?.tokenExpiresAt
    ? NOTIFICATION_ADDRESS_TOKEN_HOURS * 3600 -
      (new Date(existing.tokenExpiresAt).getTime() - Date.now()) / 1000
    : Number.POSITIVE_INFINITY;

  if (
    existing &&
    !existing.verifiedAt &&
    normalizeNotificationEmail(existing.email) === normalized &&
    issuedSecondsAgo < NOTIFICATION_ADDRESS_RESEND_SECONDS
  ) {
    return { ok: false, message: "A confirmation email was just sent. Check that inbox, including junk." };
  }

  const rawToken = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + NOTIFICATION_ADDRESS_TOKEN_HOURS * 60 * 60 * 1000);

  const { error } = await supabase.from("notification_email_overrides").upsert(
    {
      employee_id: session.employeeId,
      email: normalized,
      verified_at: null,
      token_hash: hashNotificationAddressToken(rawToken),
      token_expires_at: expiresAt.toISOString(),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "employee_id" },
  );

  if (error) {
    return { ok: false, message: `Could not save that address: ${error.message}` };
  }

  const sent = await sendNotificationAddressConfirmationEmail({
    to: normalized,
    recipientName: session.displayName?.split(" ")[0] || "there",
    confirmUrl: `${getPublicAppUrl(null)}/notifications/confirm-email?token=${rawToken}`,
    currentEmail: current?.email ?? null,
  });

  revalidatePath("/notifications/settings");

  return sent.ok
    ? { ok: true, message: `Confirmation sent to ${normalized}. Notifications keep going to your current address until you confirm.` }
    : { ok: false, message: "That address was saved but the confirmation email could not be sent. Try again shortly." };
}

/** Drops a pending or confirmed address, reverting to the personnel record. */
export async function clearNotificationEmailOverride() {
  const session = await requireActionRole(["admin", "leader", "worker"]);

  if (!session?.employeeId) {
    return { ok: false, message: "Your account is not linked to an employee record." };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return { ok: false, message: "Supabase is not configured yet. Notification settings are unavailable." };
  }

  const { error } = await supabase
    .from("notification_email_overrides")
    .delete()
    .eq("employee_id", session.employeeId);

  if (error) {
    return { ok: false, message: `Could not clear that address: ${error.message}` };
  }

  revalidatePath("/notifications/settings");

  return { ok: true, message: "Notifications will go to the address on your personnel record." };
}

/**
 * Confirms an address from the link that was emailed to it.
 *
 * Possessing the token is the proof, exactly as with an invite, so this does
 * not require a session — the link may well be opened in a different browser
 * from the one that asked for it.
 */
export async function confirmNotificationEmail(token: string) {
  const supabase = getSupabaseAdminClient();

  if (!supabase || isBlank(token)) {
    return { ok: false as const, reason: "invalid" as const };
  }

  const { data, error } = await supabase
    .from("notification_email_overrides")
    .select("employee_id, token_expires_at, verified_at")
    .eq("token_hash", hashNotificationAddressToken(token))
    .maybeSingle();

  const row = data as
    | { employee_id: string; token_expires_at: string | null; verified_at: string | null }
    | null;

  if (error || !row) {
    return { ok: false as const, reason: "invalid" as const };
  }

  if (isTokenExpired(row.token_expires_at, new Date().toISOString())) {
    return { ok: false as const, reason: "expired" as const };
  }

  const { error: updateError } = await supabase
    .from("notification_email_overrides")
    .update({
      verified_at: new Date().toISOString(),
      token_hash: null,
      token_expires_at: null,
      updated_at: new Date().toISOString(),
    })
    .eq("employee_id", row.employee_id);

  if (updateError) {
    return { ok: false as const, reason: "failed" as const };
  }

  revalidatePath("/notifications/settings");

  return { ok: true as const, reason: "confirmed" as const };
}

/**
 * What removing one competency from one person would clear.
 *
 * Fetched when the confirmation dialog opens rather than with the page. The
 * Personnel snapshot used to carry every assignment, sub-schedule assignment
 * and overtime claim ever written for the whole roster — thousands of rows,
 * none of them displayed — so that this dialog could filter three of them.
 */
export async function getCompetencyRemovalImpacts(input: {
  employeeId: string;
  competencyId: string;
}) {
  const session = await requireActionRole(["admin", "leader"]);

  if (!session) {
    return { ok: false as const, message: "You do not have permission to edit personnel." };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return { ok: false as const, message: "Supabase is not configured yet." };
  }

  const employeeResult = await supabase
    .from("employees")
    .select("id, company_id, site_id, business_area_id")
    .eq("id", input.employeeId)
    .maybeSingle();
  const employeeRow = employeeResult.data as ScopedDatabaseRow | null;

  if (employeeResult.error || !employeeRow || !canAccessScope(session, scopeFromRow(employeeRow))) {
    return { ok: false as const, message: "You do not have permission to edit that employee." };
  }

  const [assignmentsResult, subScheduleResult, claimsResult] = await Promise.all([
    supabase
      .from("schedule_assignments")
      .select("schedule_id, assignment_date")
      .eq("employee_id", input.employeeId)
      .eq("competency_id", input.competencyId),
    supabase
      .from("sub_schedule_assignments")
      .select("sub_schedule_id, assignment_date")
      .eq("employee_id", input.employeeId)
      .eq("competency_id", input.competencyId),
    supabase
      .from("overtime_claims")
      .select("id, schedule_id, sub_schedule_id, assignment_date")
      .eq("employee_id", input.employeeId)
      .eq("competency_id", input.competencyId),
  ]);

  const firstError = assignmentsResult.error ?? subScheduleResult.error ?? claimsResult.error;

  if (firstError) {
    return { ok: false as const, message: `Could not check what that change affects: ${firstError.message}` };
  }

  return {
    ok: true as const,
    assignments: ((assignmentsResult.data as Array<{ schedule_id: string | null; assignment_date: string }> | null) ?? []).map(
      (row) => ({ scheduleId: row.schedule_id, date: row.assignment_date }),
    ),
    subScheduleAssignments: ((subScheduleResult.data as Array<{ sub_schedule_id: string; assignment_date: string }> | null) ?? []).map(
      (row) => ({ subScheduleId: row.sub_schedule_id, date: row.assignment_date }),
    ),
    overtimeClaims: ((claimsResult.data as Array<{
      id: string;
      schedule_id: string | null;
      sub_schedule_id: string | null;
      assignment_date: string;
    }> | null) ?? []).map((row) => ({
      id: row.id,
      scheduleId: row.schedule_id,
      subScheduleId: row.sub_schedule_id,
      date: row.assignment_date,
    })),
  };
}
