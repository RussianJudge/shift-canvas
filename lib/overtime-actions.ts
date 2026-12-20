import "server-only";

import { revalidatePath } from "next/cache";
import { toDatabaseScope } from "@/lib/action-scope";
import { getScheduleReferenceSnapshot } from "@/lib/data";
import {
  buildOvertimeAssignmentNote,
  buildSwapOvertimeAssignmentRows,
  parseOvertimeAssignmentNote,
  type OvertimeAssignmentRow,
} from "@/lib/overtime";
import { findOvertimeBlocker, isPostingInThePast } from "@/lib/overtime-eligibility";
import {
  buildAssignmentIndex,
  createAssignmentKey,
  createSetRangeKey,
  getCurrentDateKey,
  getEmployeeMap,
  getExtendedMonthDays,
  getScheduleById,
  getWorkedSetDays,
  isCompletedSetCoveringDates,
  needsNightBeforeFirstDayShiftConfirmation,
  shiftForDate,
  uniqueSortedDates,
} from "@/lib/scheduling";
import { getSupabaseAdminClient } from "@/lib/supabase";
import type {
  AppSession, ClaimOvertimePostingInput, ReleaseOvertimePostingInput, SchedulerSnapshot, ShiftKind,
} from "@/lib/types";

type SupabaseAdminClient = NonNullable<ReturnType<typeof getSupabaseAdminClient>>;
const BUSINESS_TIME_ZONE = "America/Edmonton";

/**
 * When an overtime claim is removed, this restores any on-team worker who had
 * been moved as part of a swap workflow back to their original competency.
 */
export async function restoreSwappedAssignmentsForClaims(
  supabase: SupabaseAdminClient,
  claims: Array<{ scheduleId: string; employeeId: string; competencyId: string; date: string }>,
) {
  if (claims.length === 0) {
    return { ok: true as const };
  }

  const groupedClaims = claims.reduce<Record<string, { scheduleId: string; employeeId: string; competencyId: string; dates: string[] }>>(
    (map, claim) => {
      const key = `${claim.scheduleId}:${claim.employeeId}:${claim.competencyId}`;
      map[key] ??= {
        scheduleId: claim.scheduleId,
        employeeId: claim.employeeId,
        competencyId: claim.competencyId,
        dates: [],
      };
      map[key].dates.push(claim.date);
      return map;
    },
    {},
  );

  for (const group of Object.values(groupedClaims)) {
    const notePrefix = `OT|claimant:${group.employeeId}|claim:${group.competencyId}|`;
    const { data, error } = await supabase
      .from("schedule_assignments")
      .select("employee_id, schedule_id, assignment_date, notes, shift_kind, company_id, site_id, business_area_id")
      .eq("schedule_id", group.scheduleId)
      .in("assignment_date", group.dates)
      .like("notes", `${notePrefix}%`);

    if (error) {
      return {
        ok: false as const,
        message: `Could not restore swapped overtime assignments: ${error.message}`,
      };
    }

    const restoreRows = ((data as Array<{
      employee_id: string;
      schedule_id: string | null;
      assignment_date: string;
      notes: string | null;
      shift_kind: ShiftKind;
      company_id: string;
      site_id: string;
      business_area_id: string;
    }> | null) ?? [])
      .flatMap((row) => {
        const parsed = parseOvertimeAssignmentNote(row.notes);

        if (
          row.employee_id === group.employeeId ||
          !parsed.originalCompetencyId
        ) {
          return [];
        }

        if (!row.schedule_id) {
          return [];
        }

        return [{
          employee_id: row.employee_id,
          schedule_id: row.schedule_id,
          assignment_date: row.assignment_date,
          competency_id: parsed.originalCompetencyId,
          time_code_id: null,
          notes: null,
          shift_kind: row.shift_kind,
          company_id: row.company_id,
          site_id: row.site_id,
          business_area_id: row.business_area_id,
        } satisfies OvertimeAssignmentRow];
      });

    if (restoreRows.length === 0) {
      continue;
    }

    const { error: restoreError } = await supabase.from("schedule_assignments").upsert(restoreRows, {
      onConflict: "schedule_id,employee_id,assignment_date",
    });

    if (restoreError) {
      return {
        ok: false as const,
        message: `Could not restore swapped overtime assignments: ${restoreError.message}`,
      };
    }
  }

  return { ok: true as const };
}

/**
 * Clears the claimant's overtime-generated rows. We remove by note metadata
 * first so releases still work even if the visible competency changed as part
 * of a swap path.
 */
export async function clearClaimantAssignmentsForClaims(
  supabase: SupabaseAdminClient,
  claims: Array<{ scheduleId: string; employeeId: string; competencyId: string; date: string }>,
) {
  if (claims.length === 0) {
    return { ok: true as const };
  }

  const groupedClaims = claims.reduce<Record<string, { scheduleId: string; employeeId: string; competencyId: string; dates: string[] }>>(
    (map, claim) => {
      const key = `${claim.scheduleId}:${claim.employeeId}:${claim.competencyId}`;
      map[key] ??= {
        scheduleId: claim.scheduleId,
        employeeId: claim.employeeId,
        competencyId: claim.competencyId,
        dates: [],
      };
      map[key].dates.push(claim.date);
      return map;
    },
    {},
  );

  for (const group of Object.values(groupedClaims)) {
    const notePrefix = `OT|claimant:${group.employeeId}|claim:${group.competencyId}|`;

    const noteDeleteResults = await Promise.all(
      group.dates.map((date) =>
        supabase
          .from("schedule_assignments")
          .delete()
          .eq("employee_id", group.employeeId)
          .eq("schedule_id", group.scheduleId)
          .eq("assignment_date", date)
          .like("notes", `${notePrefix}%`),
      ),
    );
    const noteDeleteError = noteDeleteResults.find((result) => result.error)?.error;

    if (noteDeleteError) {
      return {
        ok: false as const,
        message: `Could not clear overtime assignments: ${noteDeleteError.message}`,
      };
    }

    const fallbackDeleteResults = await Promise.all(
      group.dates.flatMap((date) => [
        supabase
          .from("schedule_assignments")
          .delete()
          .eq("employee_id", group.employeeId)
          .eq("schedule_id", group.scheduleId)
          .eq("assignment_date", date)
          .eq("competency_id", group.competencyId),
        supabase
          .from("schedule_assignments")
          .delete()
          .eq("employee_id", group.employeeId)
          .eq("schedule_id", group.scheduleId)
          .eq("assignment_date", date)
          .eq("time_code_id", group.competencyId),
      ]),
    );
    const fallbackDeleteError = fallbackDeleteResults.find((result) => result.error)?.error;

    if (fallbackDeleteError) {
      return {
        ok: false as const,
        message: `Could not clear overtime assignments: ${fallbackDeleteError.message}`,
      };
    }
  }

  return { ok: true as const };
}

/** Claims a posting and writes the mirrored assignments on the target team. */
export async function claimOvertimeForSession(
  session: AppSession | null,
  input: ClaimOvertimePostingInput,
  // Mobile resolves the posting against a fresh, scoped board in this request.
  currentBoard?: SchedulerSnapshot,
) {
  if (!session) {
    return {
      ok: false,
      message: "You do not have permission to claim overtime postings.",
    };
  }

  if (session.role === "worker" && session.employeeId !== input.employeeId) {
    return {
      ok: false,
      message: "Workers can only claim overtime as themselves.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Overtime postings are unavailable.",
    };
  }

  const normalizedDates = uniqueSortedDates(input.dates);

  if (normalizedDates.length === 0) {
    return {
      ok: false,
      message: "No overtime dates were provided.",
    };
  }

  // The board disables the control, but a disabled control is not a rule.
  if (isPostingInThePast(normalizedDates, getCurrentDateKey(BUSINESS_TIME_ZONE))) {
    return {
      ok: false,
      message: "That overtime has already been worked and can no longer be claimed.",
    };
  }

  const targetScheduleId = input.scheduleId ?? null;
  const targetSubScheduleId = input.subScheduleId ?? null;
  const targetCompetencyId = input.competencyId ?? null;
  const targetTimeCodeId = input.timeCodeId ?? null;

  if ((targetScheduleId ? 1 : 0) + (targetSubScheduleId ? 1 : 0) !== 1) {
    return {
      ok: false,
      message: "Choose exactly one overtime target: either a main schedule or a sub-schedule.",
    };
  }

  if ((targetCompetencyId ? 1 : 0) + (targetTimeCodeId ? 1 : 0) !== 1) {
    return {
      ok: false,
      message: "Choose exactly one overtime assignment: either a competency or a time code.",
    };
  }

  const month = normalizedDates[0]?.slice(0, 7);
  const snapshot = currentBoard ?? await getScheduleReferenceSnapshot(month, session, {
    includeEmployeeCompetencies: true,
    includeCompetencies: true,
    includeTimeCodes: true,
    includeSubSchedules: true,
    includeAssignments: true,
    includeSubScheduleAssignments: true,
    includeOvertimeClaims: true,
    includeManualOvertimePostings: true,
    includeCompletedSets: true,
    assignmentWindow: "extended",
    completedSetWindow: "extended",
  });
  const employeeMap = getEmployeeMap(snapshot.schedules);
  const employee = employeeMap[input.employeeId];
  const employeeSchedule = employee ? getScheduleById(snapshot, employee.scheduleId) : null;
  const targetSchedule = targetScheduleId ? getScheduleById(snapshot, targetScheduleId) : null;
  const targetSubSchedule = targetSubScheduleId
    ? snapshot.subSchedules.find((entry) => entry.id === targetSubScheduleId) ?? null
    : null;
  const competency = targetCompetencyId
    ? snapshot.competencies.find((entry) => entry.id === targetCompetencyId) ?? null
    : null;
  const timeCode = targetTimeCodeId
    ? snapshot.timeCodes.find((entry) => entry.id === targetTimeCodeId) ?? null
    : null;
  const coverageCompetencyId = targetCompetencyId ? input.coverageCompetencyId ?? targetCompetencyId : null;
  const coverageCompetency = coverageCompetencyId
    ? snapshot.competencies.find((entry) => entry.id === coverageCompetencyId) ?? null
    : null;
  const assignmentIndex = buildAssignmentIndex(snapshot.assignments);
  const manualPosting = input.manualPostingId
    ? snapshot.manualOvertimePostings.find((posting) => posting.id === input.manualPostingId)
    : null;
  const targetAssignmentId = competency?.id ?? timeCode?.id ?? null;

  if (!employee || !employeeSchedule || (!competency && !timeCode) || (!targetSchedule && !targetSubSchedule)) {
    return {
      ok: false,
      message: "Could not find the employee or assignment for this posting.",
    };
  }

  if (competency && !employee.competencyIds.includes(competency.id)) {
    return {
      ok: false,
      message: `${employee.name} is not qualified for ${competency.code}.`,
    };
  }

  if (targetSchedule && competency && !targetSchedule.competencyIds.includes(competency.id)) {
    return {
      ok: false,
      message: "That competency is not enabled for the selected main schedule.",
    };
  }

  if (targetSchedule && coverageCompetencyId && !targetSchedule.competencyIds.includes(coverageCompetencyId)) {
    return {
      ok: false,
      message: "That coverage competency is not enabled for the selected main schedule.",
    };
  }

  if (timeCode && timeCode.usageMode === "projected_only") {
    return {
      ok: false,
      message: "Projected-only time codes cannot be used for overtime claims.",
    };
  }

  const checkAvailability = () => {
    const blocker = findOvertimeBlocker(employee, { competencyId: targetCompetencyId, dates: normalizedDates }, snapshot);
    if (!blocker) return null;
    return {
      ok: false,
      message: blocker === "mutual-on-date"
        ? `${employee.name} has a mutual scheduled on one or more posting dates.`
        : `${employee.name} is not available for every shift in that posting.`,
    };
  };

  if (targetSubSchedule) {
    if (competency && !targetSubSchedule.competencyIds.includes(competency.id)) {
      return {
        ok: false,
        message: "That competency is not enabled for the selected sub-schedule.",
      };
    }

    if (input.manualPostingId) {
      if (!manualPosting) {
        return {
          ok: false,
          message: "That manual overtime posting no longer exists.",
        };
      }

      if (
        manualPosting.subScheduleId !== targetSubSchedule.id ||
        (manualPosting.competencyId ?? null) !== targetCompetencyId ||
        (manualPosting.timeCodeId ?? null) !== targetTimeCodeId ||
        manualPosting.dates.length !== normalizedDates.length ||
        manualPosting.dates.some((date, index) => date !== normalizedDates[index])
      ) {
        return {
          ok: false,
          message: "That manual overtime posting changed. Refresh and try again.",
        };
      }
    }

    if (timeCode) {
      if (input.swapEmployeeId || coverageCompetencyId) {
        return {
          ok: false,
          message: "Time-code overtime postings only support direct claims.",
        };
      }
    } else if (coverageCompetencyId !== competency!.id || input.swapEmployeeId) {
      return {
        ok: false,
        message: "Sub-schedule overtime postings only support direct claims.",
      };
    }

    if (input.manualPostingId) {
      const manualPostingClaims = snapshot.overtimeClaims.filter(
        (claim) => claim.manualPostingId === input.manualPostingId,
      );
      const distinctClaimants = Array.from(new Set(manualPostingClaims.map((claim) => claim.employeeId)));

      if (distinctClaimants.includes(input.employeeId)) {
        return {
          ok: false,
          message: `${employee.name} already claimed that manual overtime posting.`,
        };
      }

      if (distinctClaimants.length >= manualPosting!.slotCount) {
        return {
          ok: false,
          message: "That manual overtime posting has already been fully claimed.",
        };
      }
    }

    const conflict = checkAvailability();
    if (conflict) return conflict;

    if (
      manualPosting?.shiftKind === "DAY" &&
      needsNightBeforeFirstDayShiftConfirmation(
        employee,
        employeeSchedule,
        snapshot,
        normalizedDates,
        manualPosting.shiftKind,
      ) &&
      !input.confirmedNightShiftTurnaround
    ) {
      return {
        ok: false,
        message: `${employee.name} is assigned to a night shift immediately before the first overtime day shift. Confirm they are on a modified schedule before claiming.`,
      };
    }

    const subScheduleScope = {
      companyId: targetSubSchedule.companyId ?? session.companyId ?? "",
      siteId: targetSubSchedule.siteId ?? session.siteId ?? "",
      businessAreaId: targetSubSchedule.businessAreaId ?? session.businessAreaId ?? "",
    };
    const assignmentRows = normalizedDates.map((date) => ({
      id: `sub-ot-${targetSubSchedule.id}-${input.employeeId}-${targetAssignmentId}-${date}`,
      sub_schedule_id: targetSubSchedule.id,
      employee_id: input.employeeId,
      assignment_date: date,
      competency_id: competency?.id ?? null,
      time_code_id: timeCode?.id ?? null,
      notes: buildOvertimeAssignmentNote({
        claimantEmployeeId: input.employeeId,
        claimedCompetencyId: targetAssignmentId!,
        coverageCompetencyId: coverageCompetencyId ?? null,
        swapEmployeeId: null,
      }),
      ...toDatabaseScope(subScheduleScope),
    }));
    const claimRows = normalizedDates.map((date) => ({
      id: `ot-sub-${targetSubSchedule.id}-${input.employeeId}-${targetAssignmentId}-${date}`,
      schedule_id: null,
      sub_schedule_id: targetSubSchedule.id,
      employee_id: input.employeeId,
      competency_id: competency?.id ?? null,
      time_code_id: timeCode?.id ?? null,
      assignment_date: date,
      manual_posting_id: input.manualPostingId ?? null,
      ...toDatabaseScope(subScheduleScope),
    }));

    const { error: assignmentError } = await supabase.from("sub_schedule_assignments").upsert(assignmentRows, {
      onConflict: "sub_schedule_id,employee_id,assignment_date",
    });

    if (assignmentError) {
      return {
        ok: false,
        message: `Could not save sub-schedule overtime assignments: ${assignmentError.message}`,
      };
    }

    const { error: claimError } = await supabase.from("overtime_claims").upsert(claimRows, {
      onConflict: "id",
    });

    if (claimError) {
      return {
        ok: false,
        message: `Could not save overtime claim: ${claimError.message}`,
      };
    }

    revalidatePath("/schedule");
    revalidatePath("/sub-schedules");
    revalidatePath("/overtime");

    return {
      ok: true,
      message: `${employee.name} was added to the overtime posting.`,
    };
  }

  if (input.manualPostingId) {
    if (!manualPosting) {
      return {
        ok: false,
        message: "That manual overtime posting no longer exists.",
      };
    }

    if (
      manualPosting.scheduleId !== targetScheduleId ||
      (manualPosting.competencyId ?? null) !== targetCompetencyId ||
      (manualPosting.timeCodeId ?? null) !== targetTimeCodeId ||
      manualPosting.dates.length !== normalizedDates.length ||
      manualPosting.dates.some((date, index) => date !== normalizedDates[index])
    ) {
      return {
        ok: false,
        message: "That manual overtime posting changed. Refresh and try again.",
      };
    }

    if (timeCode) {
      if (input.swapEmployeeId || coverageCompetencyId) {
        return {
          ok: false,
          message: "Time-code overtime postings only support direct claims.",
        };
      }
    } else if (coverageCompetencyId !== competency!.id || input.swapEmployeeId) {
      return {
        ok: false,
        message: "Manual overtime postings only support direct claims.",
      };
    }

    const manualPostingClaims = snapshot.overtimeClaims.filter(
      (claim) => claim.manualPostingId === input.manualPostingId,
    );
    const distinctClaimants = Array.from(new Set(manualPostingClaims.map((claim) => claim.employeeId)));

    if (distinctClaimants.includes(input.employeeId)) {
      return {
        ok: false,
        message: `${employee.name} already claimed that manual overtime posting.`,
      };
    }

    if (distinctClaimants.length >= manualPosting.slotCount) {
      return {
        ok: false,
        message: "That manual overtime posting has already been fully claimed.",
      };
    }
  }

  let swapAssignmentRows: OvertimeAssignmentRow[] = [];

  if (timeCode) {
    if (input.swapEmployeeId || coverageCompetencyId) {
      return {
        ok: false,
        message: "Time-code overtime postings only support direct claims.",
      };
    }
  } else if (coverageCompetencyId !== competency!.id) {
    if (!input.swapEmployeeId) {
      return {
        ok: false,
        message: "That overtime swap is missing the team member to rotate.",
      };
    }

    const swapEmployee = employeeMap[input.swapEmployeeId];

    if (!swapEmployee || swapEmployee.scheduleId !== targetScheduleId) {
      return {
        ok: false,
        message: "Could not find the team member to rotate for that posting.",
      };
    }

    if (!swapEmployee.competencyIds.includes(coverageCompetencyId!)) {
      return {
        ok: false,
        message: `${swapEmployee.name} cannot be moved to ${coverageCompetency!.code}.`,
      };
    }

    for (const date of normalizedDates) {
      const swapSelection = assignmentIndex[createAssignmentKey(targetScheduleId ?? "", swapEmployee.id, date)] ?? {
        competencyId: null,
        timeCodeId: null,
      };

      if (swapSelection.competencyId !== competency!.id) {
        return {
          ok: false,
          message: `${swapEmployee.name} is no longer on ${competency!.code} for every shift in that posting.`,
        };
      }
    }

    swapAssignmentRows = buildSwapOvertimeAssignmentRows({
      claimantEmployeeId: input.employeeId,
      claimedCompetencyId: competency!.id,
      coverageCompetencyId: coverageCompetencyId!,
      swapEmployeeId: swapEmployee.id,
      dates: normalizedDates,
      targetScheduleId: targetScheduleId ?? "",
      shiftKindForDate: (date) => shiftForDate(targetSchedule!, date),
    });
  }

  if (!manualPosting) {
    const fullSetDays = getWorkedSetDays(targetSchedule!, getExtendedMonthDays(month), normalizedDates[0] ?? null);
    const completedSetRangeKeys = new Set(
      snapshot.completedSets.map((entry) => createSetRangeKey(entry.scheduleId, entry.startDate, entry.endDate)),
    );
    const completedRangeCoversPosting = isCompletedSetCoveringDates(
      snapshot.completedSets,
      targetScheduleId ?? "",
      normalizedDates,
    );

    if (
      fullSetDays.length === 0 ||
      (!completedRangeCoversPosting &&
        !completedSetRangeKeys.has(
          createSetRangeKey(
            targetScheduleId ?? "",
            fullSetDays[0].date,
            fullSetDays[fullSetDays.length - 1].date,
          ),
        ))
    ) {
      return {
        ok: false,
        message: "That set is not marked schedule complete yet.",
      };
    }
  }

  const firstDateShiftKind =
    manualPosting?.shiftKind ?? (normalizedDates[0] ? shiftForDate(targetSchedule!, normalizedDates[0]) : "OFF");

  if (
    needsNightBeforeFirstDayShiftConfirmation(
      employee,
      employeeSchedule,
      snapshot,
      normalizedDates,
      firstDateShiftKind,
    ) &&
    !input.confirmedNightShiftTurnaround
  ) {
    return {
      ok: false,
      message: `${employee.name} is assigned to a night shift immediately before the first overtime day shift. Confirm they are on a modified schedule before claiming.`,
    };
  }

  const conflict = checkAvailability();
  if (conflict) return conflict;

  const assignmentRows = normalizedDates.map((date) => ({
    employee_id: input.employeeId,
    schedule_id: targetScheduleId,
    assignment_date: date,
    competency_id: competency?.id ?? null,
    time_code_id: timeCode?.id ?? null,
    notes: buildOvertimeAssignmentNote({
      claimantEmployeeId: input.employeeId,
      claimedCompetencyId: targetAssignmentId!,
      coverageCompetencyId: coverageCompetencyId ?? null,
      swapEmployeeId: input.swapEmployeeId ?? null,
    }),
    shift_kind: shiftForDate(targetSchedule!, date),
    ...toDatabaseScope({
      companyId: targetSchedule!.companyId ?? session.companyId ?? "",
      siteId: targetSchedule!.siteId ?? session.siteId ?? "",
      businessAreaId: targetSchedule!.businessAreaId ?? session.businessAreaId ?? "",
    }),
  }));

  const claimRows = normalizedDates.map((date) => ({
    id: `ot-${targetScheduleId}-${input.employeeId}-${targetAssignmentId}-${date}`,
    schedule_id: targetScheduleId,
    sub_schedule_id: null,
    employee_id: input.employeeId,
    competency_id: competency?.id ?? null,
    time_code_id: timeCode?.id ?? null,
    assignment_date: date,
    manual_posting_id: input.manualPostingId ?? null,
    ...toDatabaseScope({
      companyId: targetSchedule!.companyId ?? session.companyId ?? "",
      siteId: targetSchedule!.siteId ?? session.siteId ?? "",
      businessAreaId: targetSchedule!.businessAreaId ?? session.businessAreaId ?? "",
    }),
  }));

  swapAssignmentRows = swapAssignmentRows.map((row) => ({
    ...row,
    schedule_id: targetScheduleId,
    ...toDatabaseScope({
      companyId: targetSchedule!.companyId ?? session.companyId ?? "",
      siteId: targetSchedule!.siteId ?? session.siteId ?? "",
      businessAreaId: targetSchedule!.businessAreaId ?? session.businessAreaId ?? "",
    }),
  }));

  const { error: assignmentError } = await supabase.from("schedule_assignments").upsert([...assignmentRows, ...swapAssignmentRows], {
    onConflict: "schedule_id,employee_id,assignment_date",
  });

  if (assignmentError) {
    return {
      ok: false,
      message: `Could not save overtime assignments: ${assignmentError.message}`,
    };
  }

  const { error: claimError } = await supabase.from("overtime_claims").upsert(claimRows, {
    onConflict: "id",
  });

  if (claimError) {
    return {
      ok: false,
      message: `Could not save overtime claim: ${claimError.message}`,
    };
  }

  revalidatePath("/schedule");
  revalidatePath("/overtime");

  return {
    ok: true,
    message: `${employee.name} was added to the overtime posting.`,
  };
}

/**
 * Releases a previously claimed overtime posting and removes the derived
 * schedule rows that were created for that claim.
 */
export async function releaseOvertimeForSession(session: AppSession | null, input: ReleaseOvertimePostingInput) {
  if (!session) {
    return {
      ok: false,
      message: "You do not have permission to release overtime postings.",
    };
  }

  if (session.role === "worker" && session.employeeId !== input.employeeId) {
    return {
      ok: false,
      message: "Workers can only release their own overtime claims.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Overtime postings are unavailable.",
    };
  }

  if (input.dates.length === 0) {
    return {
      ok: false,
      message: "No overtime dates were provided.",
    };
  }

  const targetCompetencyId = input.competencyId ?? null;
  const targetTimeCodeId = input.timeCodeId ?? null;
  const targetAssignmentId = targetCompetencyId ?? targetTimeCodeId;

  if ((targetCompetencyId ? 1 : 0) + (targetTimeCodeId ? 1 : 0) !== 1) {
    return {
      ok: false,
      message: "Choose exactly one overtime assignment to release.",
    };
  }

  if (input.subScheduleId) {
    let claimDeleteQuery = supabase
      .from("overtime_claims")
      .delete()
      .eq("sub_schedule_id", input.subScheduleId)
      .eq("employee_id", input.employeeId)
      .in("assignment_date", input.dates);

    claimDeleteQuery = targetCompetencyId
      ? claimDeleteQuery.eq("competency_id", targetCompetencyId)
      : claimDeleteQuery.eq("time_code_id", targetTimeCodeId!);

    const { error: claimDeleteError } = await claimDeleteQuery;

    if (claimDeleteError) {
      return {
        ok: false,
        message: `Could not release overtime claim: ${claimDeleteError.message}`,
      };
    }

    const deleteResults = await Promise.all(
      input.dates.map((date) =>
        (targetCompetencyId
          ? supabase
              .from("sub_schedule_assignments")
              .delete()
              .eq("sub_schedule_id", input.subScheduleId)
              .eq("employee_id", input.employeeId)
              .eq("assignment_date", date)
              .eq("competency_id", targetCompetencyId)
          : supabase
              .from("sub_schedule_assignments")
              .delete()
              .eq("sub_schedule_id", input.subScheduleId)
              .eq("employee_id", input.employeeId)
              .eq("assignment_date", date)
              .eq("time_code_id", targetTimeCodeId!)),
      ),
    );

    const deleteError = deleteResults.find((result) => result.error)?.error;

    if (deleteError) {
      return {
        ok: false,
        message: `Could not clear sub-schedule overtime assignments: ${deleteError.message}`,
      };
    }

    revalidatePath("/schedule");
    revalidatePath("/sub-schedules");
    revalidatePath("/overtime");

    return {
      ok: true,
      message: "Overtime claim released.",
    };
  }

  const restoreResult = await restoreSwappedAssignmentsForClaims(
    supabase,
    input.dates.map((date) => ({
      scheduleId: input.scheduleId ?? "",
      employeeId: input.employeeId,
      competencyId: targetAssignmentId ?? "",
      date,
    })),
  );

  if (!restoreResult.ok) {
    return {
      ok: false,
      message: restoreResult.message,
    };
  }

  const { error: claimDeleteError } = await supabase
    .from("overtime_claims")
    .delete()
    .eq("schedule_id", input.scheduleId ?? "")
    .eq("employee_id", input.employeeId)
    .in("assignment_date", input.dates)
    .match(targetCompetencyId ? { competency_id: targetCompetencyId } : { time_code_id: targetTimeCodeId! });

  if (claimDeleteError) {
    return {
      ok: false,
      message: `Could not release overtime claim: ${claimDeleteError.message}`,
    };
  }

  const clearAssignmentsResult = await clearClaimantAssignmentsForClaims(
    supabase,
    input.dates.map((date) => ({
      scheduleId: input.scheduleId ?? "",
      employeeId: input.employeeId,
      competencyId: targetAssignmentId ?? "",
      date,
    })),
  );

  if (!clearAssignmentsResult.ok) {
    return {
      ok: false,
      message: clearAssignmentsResult.message,
    };
  }

  revalidatePath("/schedule");
  revalidatePath("/overtime");

  return {
    ok: true,
    message: "Overtime claim released.",
  };
}
