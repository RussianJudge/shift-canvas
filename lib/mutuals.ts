import { createAssignmentKey, getMonthDays, shiftForDate } from "@/lib/scheduling";
import type { ShiftKind } from "@/lib/types";

const mutualDate = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

/** Each side of a swap can be in a different year from the board. */
export function formatMutualDate(isoDate: string) {
  return mutualDate.format(new Date(`${isoDate}T00:00:00Z`));
}

/** Shared UTC cutoff for both mutual forms and their server actions. */
export function getMutualDateLimit(horizonMonths: number, now = new Date()) {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + horizonMonths, now.getUTCDate()))
    .toISOString()
    .slice(0, 10);
}

export function getMutualDateWindow(horizonMonths: number, now = new Date()) {
  const limit = getMutualDateLimit(horizonMonths, now);
  const firstYear = now.getUTCFullYear();
  const lastYear = Number(limit.slice(0, 4));
  const years = Array.from({ length: lastYear - firstYear + 1 }, (_, i) => String(firstYear + i));

  // Keep earlier months in this year available for back-dated corrections.
  function resolveMonth(preferred: string) {
    if (preferred < firstYear + "-01") return now.toISOString().slice(0, 7);
    return preferred > limit.slice(0, 7) ? limit.slice(0, 7) : preferred;
  }

  return { limit, years, resolveMonth };
}

export function getMutualShiftDates(schedule: Parameters<typeof shiftForDate>[0], month: string, limit: string) {
  return getMonthDays(month).flatMap(({ date }) => {
    if (date > limit) return [];
    const shiftKind = shiftForDate(schedule, date);
    return shiftKind === "OFF" ? [] : [{ date, shiftKind }];
  });
}

/**
 * Helpers for encoding accepted-mutual schedule rows.
 *
 * Mutual swaps are written into the same `schedule_assignments` table as the
 * main schedule. The note metadata tells the UI which schedule a borrowed row
 * belongs to and gives cancellation logic enough information to restore the
 * original cell state later.
 */
export type MutualAssignmentRow = {
  employee_id: string;
  schedule_id: string;
  assignment_date: string;
  competency_id: string | null;
  time_code_id: string | null;
  notes: string | null;
  shift_kind: ShiftKind;
  company_id?: string;
  site_id?: string;
  business_area_id?: string;
};

export type ParsedMutualAssignmentNote = {
  postingId: string | null;
  targetScheduleId: string | null;
  partnerEmployeeId: string | null;
  originalCompetencyId: string | null;
  originalTimeCodeId: string | null;
};

type ExistingMutualAssignmentState = {
  competency_id: string | null;
  time_code_id: string | null;
};

export function buildMutualAssignmentNote({
  postingId,
  targetScheduleId,
  partnerEmployeeId,
  originalCompetencyId,
  originalTimeCodeId,
}: {
  postingId: string;
  targetScheduleId: string;
  partnerEmployeeId: string;
  originalCompetencyId?: string | null;
  originalTimeCodeId?: string | null;
}) {
  const parts = [
    "MUT",
    `posting:${postingId}`,
    `target:${targetScheduleId}`,
    `partner:${partnerEmployeeId}`,
  ];

  if (originalCompetencyId) {
    parts.push(`origc:${originalCompetencyId}`);
  }

  if (originalTimeCodeId) {
    parts.push(`origt:${originalTimeCodeId}`);
  }

  return parts.join("|");
}

export function parseMutualAssignmentNote(note: string | null | undefined): ParsedMutualAssignmentNote {
  if (!note?.startsWith("MUT|")) {
    return {
      postingId: null,
      targetScheduleId: null,
      partnerEmployeeId: null,
      originalCompetencyId: null,
      originalTimeCodeId: null,
    };
  }

  const values = new Map(
    note
      .split("|")
      .slice(1)
      .map((part) => {
        const [key, value] = part.split(":");
        return [key, value ?? ""];
      }),
  );

  return {
    postingId: values.get("posting") || null,
    targetScheduleId: values.get("target") || null,
    partnerEmployeeId: values.get("partner") || null,
    originalCompetencyId: values.get("origc") || null,
    originalTimeCodeId: values.get("origt") || null,
  };
}

/**
 * Builds the schedule-assignment rows created when a mutual is accepted.
 *
 * Each worker keeps a row on their own dates and also gets a mirrored borrowed
 * row on the partner schedule for the dates they are covering. All involved
 * rows use time code `M`, while the note payload preserves the cell's original
 * state so leader cancellation can restore it later.
 */
export function buildAcceptedMutualAssignmentRows({
  postingId,
  mutualTimeCodeId,
  originalWorkerId,
  originalWorkerScheduleId,
  originalDates,
  applicantEmployeeId,
  applicantScheduleId,
  applicantDates,
  existingAssignments,
}: {
  postingId: string;
  mutualTimeCodeId: string;
  originalWorkerId: string;
  originalWorkerScheduleId: string;
  originalDates: Array<{ date: string; shiftKind: ShiftKind }>;
  applicantEmployeeId: string;
  applicantScheduleId: string;
  applicantDates: Array<{ date: string; shiftKind: ShiftKind }>;
  existingAssignments: Map<string, ExistingMutualAssignmentState>;
}) {
  const buildRow = ({
    employeeId,
    date,
    shiftKind,
    targetScheduleId,
    partnerEmployeeId,
  }: {
    employeeId: string;
    date: string;
    shiftKind: ShiftKind;
    targetScheduleId: string;
    partnerEmployeeId: string;
  }) => {
    const original = existingAssignments.get(createAssignmentKey(targetScheduleId, employeeId, date));

    return {
      employee_id: employeeId,
      schedule_id: targetScheduleId,
      assignment_date: date,
      competency_id: null,
      time_code_id: mutualTimeCodeId,
      notes: buildMutualAssignmentNote({
        postingId,
        targetScheduleId,
        partnerEmployeeId,
        originalCompetencyId: original?.competency_id ?? null,
        originalTimeCodeId: original?.time_code_id ?? null,
      }),
      shift_kind: shiftKind,
    } satisfies MutualAssignmentRow;
  };

  return [
    ...originalDates.flatMap((row) => [
      buildRow({
        employeeId: originalWorkerId,
        date: row.date,
        shiftKind: row.shiftKind,
        targetScheduleId: originalWorkerScheduleId,
        partnerEmployeeId: applicantEmployeeId,
      }),
      buildRow({
        employeeId: applicantEmployeeId,
        date: row.date,
        shiftKind: row.shiftKind,
        targetScheduleId: originalWorkerScheduleId,
        partnerEmployeeId: originalWorkerId,
      }),
    ]),
    ...applicantDates.flatMap((row) => [
      buildRow({
        employeeId: applicantEmployeeId,
        date: row.date,
        shiftKind: row.shiftKind,
        targetScheduleId: applicantScheduleId,
        partnerEmployeeId: originalWorkerId,
      }),
      buildRow({
        employeeId: originalWorkerId,
        date: row.date,
        shiftKind: row.shiftKind,
        targetScheduleId: applicantScheduleId,
        partnerEmployeeId: applicantEmployeeId,
      }),
    ]),
  ];
}

/**
 * An accepted swap whose shifts have all been worked.
 *
 * There is no `completed` value in `MutualStatus`, and inventing one would be
 * a schema change — so completion is derived from the dates the two sides
 * already carry. Both halves count: the owner's shifts and those of the
 * application that was accepted. A swap is complete only once every one of
 * those dates is in the past, which keeps a half-finished exchange visible
 * under Accepted where it still needs attention.
 *
 * `today` is a YYYY-MM-DD key in the business timezone, and dates are compared
 * as strings so no timezone is reintroduced here.
 */
export function isMutualExchangeComplete(
  posting: {
    status: string;
    dates: string[];
    acceptedApplicationId: string | null;
    applications: Array<{ id: string; dates: string[] }>;
  },
  today: string,
): boolean {
  if (posting.status !== "accepted" || !posting.acceptedApplicationId) {
    return false;
  }

  const accepted = posting.applications.find(
    (application) => application.id === posting.acceptedApplicationId,
  );

  if (!accepted) {
    return false;
  }

  const bothSides = [...posting.dates, ...accepted.dates];

  if (bothSides.length === 0) {
    return false;
  }

  return bothSides.every((date) => date < today);
}
