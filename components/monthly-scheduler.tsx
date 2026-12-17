"use client";

import { beginNavigation, navigationTime, WorkspaceMilestone } from "@/components/workspace-performance";

import type { CSSProperties, ReactNode } from "react";
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, useTransition, startTransition } from "react";
import { createPortal } from "react-dom";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { useVirtualizer } from "@tanstack/react-virtual";

import {
  cancelTemporaryLoan,
  createTemporaryLoan,
  saveAssignments,
  saveScheduleEmployeeOrder,
  setScheduleSetCompletion,
} from "@/app/actions";
import { AppDateSelector } from "@/components/app-date-selector";
import { IconButton } from "@/components/ui/button";
import { ScheduleContextSelector } from "@/components/schedule-context-selector";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { deriveInitials } from "@/lib/initials";
import { parseMutualAssignmentNote } from "@/lib/mutuals";
import { parseOvertimeAssignmentNote } from "@/lib/overtime";
import { parseTemporaryLoanAssignmentNote } from "@/lib/temporary-loans";
import { useWorkspaceNavigationGuard } from "@/components/workspace-shell";
import {
  getManualEntryTimeCodes,
} from "@/lib/sub-schedules";
import {
  createAssignmentKey,
  findWeekIndexForDate,
  formatMonthLabel,
  getCompetencyMap,
  getCompletedSetDatesForMonth,
  getEmployeeMap,
  getExtendedMonthDays,
  getMonthDays,
  getScheduleById,
  getTimeCodeMap,
  getWeeksForMonth,
  getWorkedSetDays,
  isCompletedSetRange,
  parseAssignmentKey,
  shiftForDate,
  toggleCompletedSetEntries,
} from "@/lib/scheduling";
import type { ScheduleWeek } from "@/lib/scheduling";
import type {
  Competency,
  Employee,
  OvertimeClaim,
  SaveAssignmentsInput,
  Schedule,
  SchedulePageSnapshot,
  ShiftKind,
  StoredAssignment,
  TimeCode,
} from "@/lib/types";

/**
 * The scheduler is the most interaction-heavy screen in the app.
 *
 * It combines:
 * - month loading
 * - unsaved draft persistence
 * - debounced auto-save
 * - set-builder workflows
 * - whole-column copy/paste from a clicked day
 * - shared shift display ordering
 * - cell editing + drag-copy
 * - borrowed overtime rows
 *
 * Comments here focus on the major interaction models rather than every small
 * render detail.
 */
const STORAGE_KEY = "shift-canvas-drafts-v2";
const COLUMN_COPY_STORAGE_KEY = "shift-canvas-column-copy-v1";
const AUTO_SAVE_DEBOUNCE_MS = 5000;
const AUTO_SAVE_SUCCESS_VISIBLE_MS = 2200;
const STALE_SNAPSHOT_PROTECTION_MS = 12000;
const SCHEDULE_ROW_HEIGHT_PX = 51;
const OVERTIME_DIRECT_CLEAR_ERROR_PREFIX = "Overtime-filled cells cannot be cleared from the schedule directly.";
type AssignmentSelection = { competencyId: string | null; timeCodeId: string | null; notes: string | null };
type PersistedDraftAssignments = Record<string, AssignmentSelection | null>;
type SelectedCell = { employeeId: string; date: string };
type LoanCancelTarget = {
  loanId: string;
  employeeName: string;
  sourceScheduleName: string;
  targetScheduleName: string;
  date: string;
};
type ShiftOrderEmployee = {
  id: string;
  name: string;
  role: string;
};
type DragRange = {
  employeeId: string;
  startIndex: number;
  currentIndex: number;
  selection: AssignmentSelection;
};
type AutosaveStatus = "idle" | "pending" | "saving" | "saved" | "error";
type AutosaveState = {
  status: AutosaveStatus;
  message: string;
};
type SaveActiveScheduleDraftsOptions = {
  reason: "auto" | "navigation" | "retry" | "bulk-action";
  updates?: StoredAssignment[];
  draftSnapshot?: Record<string, AssignmentSelection>;
};

function resolveInitialScheduleSelection(
  snapshot: SchedulePageSnapshot,
  forcedScheduleId: string | null,
  initialSelectedScheduleId?: string | null,
) {
  if (forcedScheduleId && snapshot.schedules.some((schedule) => schedule.id === forcedScheduleId)) {
    return forcedScheduleId;
  }

  if (snapshot.selectedScheduleId && snapshot.schedules.some((schedule) => schedule.id === snapshot.selectedScheduleId)) {
    return snapshot.selectedScheduleId;
  }

  if (initialSelectedScheduleId && snapshot.schedules.some((schedule) => schedule.id === initialSelectedScheduleId)) {
    return initialSelectedScheduleId;
  }

  return snapshot.schedules[0]?.id ?? "";
}

function PrinterIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M7 8V4h10v4" />
      <path d="M7 17H5a2 2 0 0 1-2-2v-4a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-2" />
      <path d="M7 14h10v6H7z" />
      <path d="M17 12h.01" />
    </svg>
  );
}

function ShiftOrderIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M7.5 7.2A7 7 0 0 1 18.8 9" />
      <path d="M18.8 9V4.8" />
      <path d="M18.8 9h-4.2" />
      <path d="M16.5 16.8A7 7 0 0 1 5.2 15" />
      <path d="M5.2 15v4.2" />
      <path d="M5.2 15h4.2" />
    </svg>
  );
}

function TemporaryLoanIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z" />
      <path d="M3.8 19a4.2 4.2 0 0 1 8.4 0" />
      <path d="M13 12h7" />
      <path d="m17 8 4 4-4 4" />
    </svg>
  );
}

type ScheduleViewMode = "month" | "week";

/**
 * A rendered grid column. Month view supplies the calendar month; week view
 * supplies seven Monday-to-Sunday days, where `isOutsideMonth` marks the days
 * the loaded month snapshot does not cover.
 */
type GridDay = {
  date: string;
  dayNumber: number;
  dayName: string;
  isWeekend: boolean;
  isOutsideMonth?: boolean;
};

type DisplayEmployee = {
  rowId: string;
  sourceEmployeeId: string;
  name: string;
  role: string;
  competencyIds: string[];
  overtimeDates?: string[];
  overtimeCompetencyByDate?: Record<string, string | null>;
  mutualDates?: string[];
  loanDates?: string[];
};

type CoverageSummary = {
  filledCells: number;
  requiredCells: number;
  assignedPeople: number;
  requiredStaff: number;
  hasOvertime: boolean;
  isUnderstaffed: boolean;
  missingDates: string[];
};
type UnfilledSetCompetency = {
  id: string;
  code: string;
  label: string;
  missingCells: number;
  missingDates: string[];
};

type CopiedSetTemplate = {
  scheduleId: string;
  sourceStartDate: string;
  setLength: number;
  selectionsByEmployeeId: Record<string, AssignmentSelection[]>;
};

type CopiedColumnTemplate = {
  scheduleId: string;
  sourceDate: string;
  selectionsByEmployeeId: Record<string, AssignmentSelection>;
};

function isAssignmentSelection(value: unknown): value is AssignmentSelection {
  if (typeof value !== "object" || value === null) {
    return false;
  }

  const selection = value as Partial<AssignmentSelection>;

  return (
    (typeof selection.competencyId === "string" || selection.competencyId === null) &&
    (typeof selection.timeCodeId === "string" || selection.timeCodeId === null) &&
    (typeof selection.notes === "string" || selection.notes === null)
  );
}

function readCopiedColumnTemplateFromStorage(): CopiedColumnTemplate | null {
  if (typeof window === "undefined") {
    return null;
  }

  const savedTemplate = window.sessionStorage.getItem(COLUMN_COPY_STORAGE_KEY);

  if (!savedTemplate) {
    return null;
  }

  try {
    const parsed = JSON.parse(savedTemplate) as Partial<CopiedColumnTemplate>;

    if (
      typeof parsed.scheduleId !== "string" ||
      typeof parsed.sourceDate !== "string" ||
      !parsed.selectionsByEmployeeId ||
      typeof parsed.selectionsByEmployeeId !== "object" ||
      !Object.values(parsed.selectionsByEmployeeId).every(isAssignmentSelection)
    ) {
      window.sessionStorage.removeItem(COLUMN_COPY_STORAGE_KEY);
      return null;
    }

    return {
      scheduleId: parsed.scheduleId,
      sourceDate: parsed.sourceDate,
      selectionsByEmployeeId: parsed.selectionsByEmployeeId,
    };
  } catch {
    window.sessionStorage.removeItem(COLUMN_COPY_STORAGE_KEY);
    return null;
  }
}

function persistCopiedColumnTemplateToStorage(template: CopiedColumnTemplate | null) {
  if (typeof window === "undefined") {
    return;
  }

  if (!template) {
    window.sessionStorage.removeItem(COLUMN_COPY_STORAGE_KEY);
    return;
  }

  window.sessionStorage.setItem(COLUMN_COPY_STORAGE_KEY, JSON.stringify(template));
}

const ScheduleAssignmentModal = dynamic(
  () =>
    import("@/components/schedule-assignment-modal").then((module) => module.ScheduleAssignmentModal),
  { ssr: false },
);

function SetCompletionWarningModal({
  scheduleName,
  dateRange,
  unfilledCompetencies,
  onCancel,
  onConfirm,
  isSubmitting,
}: {
  scheduleName: string;
  dateRange: string;
  unfilledCompetencies: UnfilledSetCompetency[];
  onCancel: () => void;
  onConfirm: () => void;
  isSubmitting: boolean;
}) {
  if (typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div className="assignment-modal-backdrop" onClick={onCancel}>
      <section className="assignment-modal set-completion-modal" onClick={(event) => event.stopPropagation()}>
        <div className="assignment-modal__header">
          <div>
            <h2 className="assignment-modal__title">Mark set complete?</h2>
            <p className="assignment-modal__context">
              For {scheduleName} {dateRange}, the following competencies are unfilled. Continuing will create overtime postings.
            </p>
          </div>
          <button type="button" className="ghost-button" onClick={onCancel} disabled={isSubmitting}>
            Close
          </button>
        </div>

        <div className="set-completion-modal__list">
          {unfilledCompetencies.map((competency) => (
            <div key={competency.id} className="set-completion-modal__row">
              <div>
                <strong>{competency.code}</strong>
                <span>{competency.label}</span>
              </div>
              <small>
                {competency.missingCells} unfilled cell{competency.missingCells === 1 ? "" : "s"} ·{" "}
                {competency.missingDates.map(formatShortDate).join(", ")}
              </small>
            </div>
          ))}
        </div>

        <div className="assignment-modal__footer">
          <button type="button" className="ghost-button" onClick={onCancel} disabled={isSubmitting}>
            Cancel
          </button>
          <button type="button" className="primary-button" onClick={onConfirm} disabled={isSubmitting}>
            {isSubmitting ? "Completing..." : "Accept and create overtime"}
          </button>
        </div>
      </section>
    </div>,
    document.body,
  );
}

function TemporaryLoanModal({
  schedules,
  competencies,
  monthDays,
  defaultTargetScheduleId,
  onCancel,
  onSubmit,
  isSubmitting,
}: {
  schedules: Schedule[];
  competencies: Competency[];
  monthDays: Array<{ date: string; dayNumber: number; dayName: string; isWeekend: boolean }>;
  defaultTargetScheduleId: string;
  onCancel: () => void;
  onSubmit: (input: { employeeId: string; targetScheduleId: string; competencyId: string; dates: string[] }) => void;
  isSubmitting: boolean;
}) {
  const employees = useMemo(
    () =>
      Array.from(
        new Map(
          schedules.flatMap((schedule) => schedule.employees.map((employee) => [employee.id, employee] as const)),
        ).values(),
      ).sort((left, right) => left.name.localeCompare(right.name)),
    [schedules],
  );
  const [employeeId, setEmployeeId] = useState(employees[0]?.id ?? "");
  const [targetScheduleId, setTargetScheduleId] = useState(defaultTargetScheduleId);
  const [competencyId, setCompetencyId] = useState("");
  const [selectedDates, setSelectedDates] = useState<string[]>([]);
  const employeeMap = useMemo(() => getEmployeeMap(schedules), [schedules]);
  const selectedEmployee = employeeMap[employeeId] ?? null;
  const sourceSchedule = selectedEmployee ? schedules.find((schedule) => schedule.id === selectedEmployee.scheduleId) ?? null : null;
  const targetSchedule = schedules.find((schedule) => schedule.id === targetScheduleId) ?? null;
  const qualifiedCompetencies = useMemo(
    () =>
      targetSchedule && selectedEmployee
        ? competencies
            .filter(
              (competency) =>
                targetSchedule.competencyIds.includes(competency.id) &&
                selectedEmployee.competencyIds.includes(competency.id),
            )
            .sort((left, right) => left.code.localeCompare(right.code))
        : [],
    [competencies, selectedEmployee, targetSchedule],
  );
  const isSameSchedule = Boolean(sourceSchedule && targetSchedule && sourceSchedule.id === targetSchedule.id);
  const canSubmit =
    Boolean(selectedEmployee && sourceSchedule && targetSchedule && competencyId && selectedDates.length > 0) &&
    !isSameSchedule &&
    !isSubmitting;

  useEffect(() => {
    if (qualifiedCompetencies.some((competency) => competency.id === competencyId)) {
      return;
    }

    setCompetencyId(qualifiedCompetencies[0]?.id ?? "");
  }, [competencyId, qualifiedCompetencies]);

  useEffect(() => {
    setSelectedDates((current) =>
      current.filter((date) => {
        if (!sourceSchedule || !targetSchedule) {
          return false;
        }

        return shiftForDate(sourceSchedule, date) !== "OFF" && shiftForDate(targetSchedule, date) !== "OFF";
      }),
    );
  }, [sourceSchedule, targetSchedule]);

  if (typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div className="assignment-modal-backdrop" onClick={onCancel}>
      <section className="assignment-modal temporary-loan-modal" onClick={(event) => event.stopPropagation()}>
        <div className="assignment-modal__header">
          <div>
            <h2 className="assignment-modal__title">Temporary loan</h2>
            <p className="assignment-modal__context">
              Loan a worker to another shift for regular worked dates.
            </p>
          </div>
          <button type="button" className="ghost-button" onClick={onCancel} disabled={isSubmitting}>
            Close
          </button>
        </div>

        <div className="modal-form-grid">
          <label className="field">
            <span>Worker</span>
            <select
              value={employeeId}
              onChange={(event) => {
                setEmployeeId(event.target.value);
                setSelectedDates([]);
              }}
              disabled={isSubmitting}
            >
              {employees.map((employee) => (
                <option key={employee.id} value={employee.id}>
                  {employee.name}
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span>Target shift</span>
            <select
              value={targetScheduleId}
              onChange={(event) => {
                setTargetScheduleId(event.target.value);
                setSelectedDates([]);
              }}
              disabled={isSubmitting}
            >
              {schedules.map((schedule) => (
                <option key={schedule.id} value={schedule.id}>
                  {schedule.name}
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span>Target competency</span>
            <select
              value={competencyId}
              onChange={(event) => setCompetencyId(event.target.value)}
              disabled={isSubmitting || qualifiedCompetencies.length === 0}
            >
              {qualifiedCompetencies.length > 0 ? (
                qualifiedCompetencies.map((competency) => (
                  <option key={competency.id} value={competency.id}>
                    {competency.code} · {competency.label}
                  </option>
                ))
              ) : (
                <option value="">No matching competencies</option>
              )}
            </select>
          </label>
        </div>

        <div className="assignment-modal__group">
          <span className="assignment-modal__label">Loan dates</span>
          <div className="temporary-loan-date-grid">
            {monthDays.map((day) => {
              const sourceShiftKind = sourceSchedule ? shiftForDate(sourceSchedule, day.date) : "OFF";
              const targetShiftKind = targetSchedule ? shiftForDate(targetSchedule, day.date) : "OFF";
              const disabled = sourceShiftKind === "OFF" || targetShiftKind === "OFF" || isSameSchedule;
              const isSelected = selectedDates.includes(day.date);

              return (
                <button
                  key={day.date}
                  type="button"
                  className={`temporary-loan-date ${isSelected ? "temporary-loan-date--selected" : ""}`}
                  disabled={disabled || isSubmitting}
                  title={
                    disabled
                      ? isSameSchedule
                        ? "Choose a different target shift"
                        : `Home ${sourceShiftKind.toLowerCase()} · target ${targetShiftKind.toLowerCase()}`
                      : `${day.dayName} ${day.date}`
                  }
                  onClick={() =>
                    setSelectedDates((current) =>
                      current.includes(day.date)
                        ? current.filter((date) => date !== day.date)
                        : [...current, day.date].sort(),
                    )
                  }
                >
                  <span>{day.dayName.slice(0, 1)}</span>
                  <strong>{day.dayNumber}</strong>
                </button>
              );
            })}
          </div>
        </div>

        <p className="toolbar-status">
          {isSameSchedule
            ? "Choose a target shift different from the worker's home shift."
            : selectedDates.length > 0
            ? `${selectedDates.length} date${selectedDates.length === 1 ? "" : "s"} selected.`
            : "Choose one or more regular worked dates."}
        </p>

        <div className="assignment-modal__footer">
          <button type="button" className="ghost-button" onClick={onCancel} disabled={isSubmitting}>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            disabled={!canSubmit}
            onClick={() =>
              onSubmit({
                employeeId,
                targetScheduleId,
                competencyId,
                dates: selectedDates,
              })
            }
          >
            {isSubmitting ? "Creating..." : "Create loan"}
          </button>
        </div>
      </section>
    </div>,
    document.body,
  );
}

function CancelTemporaryLoanModal({
  target,
  onCancel,
  onConfirm,
  isSubmitting,
}: {
  target: LoanCancelTarget;
  onCancel: () => void;
  onConfirm: () => void;
  isSubmitting: boolean;
}) {
  if (typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div className="assignment-modal-backdrop" onClick={onCancel}>
      <section className="assignment-modal" onClick={(event) => event.stopPropagation()}>
        <div className="assignment-modal__header">
          <div>
            <h2 className="assignment-modal__title">Cancel temporary loan?</h2>
            <p className="assignment-modal__context">
              {target.employeeName} · {formatShortDate(target.date)}
            </p>
          </div>
          <button type="button" className="ghost-button" onClick={onCancel} disabled={isSubmitting}>
            Close
          </button>
        </div>

        <p className="toolbar-status">
          This will remove the loan from {target.targetScheduleName} and restore the home shift marker on{" "}
          {target.sourceScheduleName}.
        </p>

        <div className="assignment-modal__footer">
          <button type="button" className="ghost-button" onClick={onCancel} disabled={isSubmitting}>
            Keep loan
          </button>
          <button type="button" className="primary-button" onClick={onConfirm} disabled={isSubmitting}>
            {isSubmitting ? "Cancelling..." : "Cancel loan"}
          </button>
        </div>
      </section>
    </div>,
    document.body,
  );
}

function ShiftOrderModal({
  scheduleName,
  employees,
  onCancel,
  onSave,
  isSubmitting,
}: {
  scheduleName: string;
  employees: ShiftOrderEmployee[];
  onCancel: () => void;
  onSave: (employeeIds: string[]) => void;
  isSubmitting: boolean;
}) {
  const [orderedEmployees, setOrderedEmployees] = useState(employees);
  const [draggedEmployeeId, setDraggedEmployeeId] = useState<string | null>(null);

  useEffect(() => {
    setOrderedEmployees(employees);
  }, [employees]);

  function moveEmployee(fromIndex: number, toIndex: number) {
    if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0) {
      return;
    }

    setOrderedEmployees((current) => {
      const next = [...current];
      const [movedEmployee] = next.splice(fromIndex, 1);

      if (!movedEmployee) {
        return current;
      }

      next.splice(toIndex, 0, movedEmployee);
      return next;
    });
  }

  if (typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <div className="assignment-modal-backdrop" onClick={onCancel}>
      <section className="assignment-modal shift-order-modal" onClick={(event) => event.stopPropagation()}>
        <div className="assignment-modal__header">
          <div>
            <h2 className="assignment-modal__title">Shift display order</h2>
            <p className="assignment-modal__context">
              Drag workers into the order everyone should see on {scheduleName}.
            </p>
          </div>
          <button type="button" className="ghost-button" onClick={onCancel} disabled={isSubmitting}>
            Close
          </button>
        </div>

        <div className="shift-order-list">
          {orderedEmployees.map((employee, index) => (
            <div
              key={employee.id}
              className={`shift-order-row ${draggedEmployeeId === employee.id ? "shift-order-row--dragging" : ""}`}
              draggable={!isSubmitting}
              onDragStart={(event) => {
                setDraggedEmployeeId(employee.id);
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", employee.id);
              }}
              onDragOver={(event) => {
                event.preventDefault();
                const fromIndex = orderedEmployees.findIndex((entry) => entry.id === draggedEmployeeId);
                moveEmployee(fromIndex, index);
              }}
              onDragEnd={() => setDraggedEmployeeId(null)}
            >
              <span className="shift-order-row__handle" aria-hidden="true">
                ::
              </span>
              <div>
                <strong>{employee.name}</strong>
                <span>{employee.role}</span>
              </div>
            </div>
          ))}
        </div>

        <div className="assignment-modal__footer">
          <button type="button" className="ghost-button" onClick={onCancel} disabled={isSubmitting}>
            Cancel
          </button>
          <button
            type="button"
            className="primary-button"
            onClick={() => onSave(orderedEmployees.map((employee) => employee.id))}
            disabled={isSubmitting}
          >
            {isSubmitting ? "Saving..." : "Save order"}
          </button>
        </div>
      </section>
    </div>,
    document.body,
  );
}

/**
 * A projected cell is read-only wherever it came from, but pointing a planner at
 * Sub-Schedules to change an overtime day would send them to the wrong place.
 */
function getProjectedCellMessage(assignment: StoredAssignment) {
  if (assignment.sourceType === "away-overtime") {
    return `This day is overtime on ${assignment.awayScheduleName ?? "another schedule"} and must be changed from Overtime.`;
  }

  return `This cell is managed by ${assignment.subScheduleName ?? "a sub-schedule"} and must be changed from Sub-Schedules.`;
}

/** Builds the visible roster, including borrowed overtime and mutual rows for the month. */
function buildDisplayEmployeesForSchedule({
  schedule,
  snapshot,
  employeeMap,
  currentMonth,
  scheduleEmployeeOrderBySchedule,
}: {
  schedule: Schedule;
  snapshot: SchedulePageSnapshot;
  employeeMap: Record<string, Employee>;
  currentMonth: string;
  scheduleEmployeeOrderBySchedule: Record<string, string[]>;
}) {
  const baseRows: DisplayEmployee[] = schedule.employees.map((employee) => ({
    rowId: `base:${employee.id}`,
    sourceEmployeeId: employee.id,
    name: employee.name,
    role: employee.role,
    competencyIds: employee.competencyIds,
  }));

  const borrowedRowsByEmployee = snapshot.overtimeClaims
    .filter((claim) => claim.scheduleId === schedule.id && claim.date.slice(0, 7) === currentMonth)
    .reduce<Record<string, DisplayEmployee>>((rows, claim) => {
      const employee = employeeMap[claim.employeeId];

      if (!employee || employee.scheduleId === schedule.id) {
        return rows;
      }

      const homeSchedule = getScheduleById(snapshot, employee.scheduleId);
      const existingDates = rows[employee.id]?.overtimeDates ?? [];
      const existingCompetencies = rows[employee.id]?.overtimeCompetencyByDate ?? {};

      rows[employee.id] = {
        rowId: `ot:${schedule.id}:${employee.id}`,
        sourceEmployeeId: employee.id,
        name: employee.name,
        role: `${employee.role} · OT from ${homeSchedule.name}`,
        competencyIds: employee.competencyIds,
        overtimeDates: existingDates.includes(claim.date)
          ? existingDates
          : [...existingDates, claim.date].sort(),
        overtimeCompetencyByDate: {
          ...existingCompetencies,
          [claim.date]: claim.competencyId,
        },
      };

      return rows;
    }, {});

  /**
   * Manual borrowed assignments are saved directly in `schedule_assignments`
   * without an `overtime_claims` row. They still need a temporary visible row on
   * the target shift, or the cell exists in Supabase but has nowhere to render
   * after a refresh.
   */
  for (const assignment of snapshot.assignments) {
    if (assignment.scheduleId !== schedule.id || assignment.date.slice(0, 7) !== currentMonth) {
      continue;
    }

    const employee = employeeMap[assignment.employeeId];

    if (!employee || employee.scheduleId === schedule.id) {
      continue;
    }

    const parsed = parseMutualAssignmentNote(assignment.notes);
    const parsedLoan = parseTemporaryLoanAssignmentNote(assignment.notes);

    if (parsed.targetScheduleId === schedule.id) {
      continue;
    }

    const homeSchedule = getScheduleById(snapshot, employee.scheduleId);
    const existingDates = borrowedRowsByEmployee[employee.id]?.overtimeDates ?? [];
    const existingLoanDates = borrowedRowsByEmployee[employee.id]?.loanDates ?? [];

    if (parsedLoan.role === "target" && parsedLoan.targetScheduleId === schedule.id) {
      borrowedRowsByEmployee[employee.id] = {
        rowId: borrowedRowsByEmployee[employee.id]?.rowId ?? `loan:${schedule.id}:${employee.id}`,
        sourceEmployeeId: employee.id,
        name: employee.name,
        role: borrowedRowsByEmployee[employee.id]?.role ?? `${employee.role} · Loan from ${homeSchedule.name}`,
        competencyIds: employee.competencyIds,
        overtimeDates: borrowedRowsByEmployee[employee.id]?.overtimeDates,
        overtimeCompetencyByDate: borrowedRowsByEmployee[employee.id]?.overtimeCompetencyByDate,
        loanDates: existingLoanDates.includes(assignment.date)
          ? existingLoanDates
          : [...existingLoanDates, assignment.date].sort(),
      };
      continue;
    }

    if (parsedLoan.loanId) {
      continue;
    }

    borrowedRowsByEmployee[employee.id] = {
      rowId: borrowedRowsByEmployee[employee.id]?.rowId ?? `manual:${schedule.id}:${employee.id}`,
      sourceEmployeeId: employee.id,
      name: employee.name,
      role: borrowedRowsByEmployee[employee.id]?.role ?? `${employee.role} · Manual from ${homeSchedule.name}`,
      competencyIds: employee.competencyIds,
      overtimeDates: existingDates.includes(assignment.date)
        ? existingDates
        : [...existingDates, assignment.date].sort(),
      overtimeCompetencyByDate: borrowedRowsByEmployee[employee.id]?.overtimeCompetencyByDate,
      loanDates: existingLoanDates.length > 0 ? existingLoanDates : undefined,
    };
  }

  const borrowedRows = Object.values(borrowedRowsByEmployee).sort((left, right) => left.name.localeCompare(right.name));

  const mutualRows = Object.values(
    snapshot.assignments
      .filter((assignment) => assignment.date.slice(0, 7) === currentMonth)
      .reduce<Record<string, DisplayEmployee>>((rows, assignment) => {
        const parsed = parseMutualAssignmentNote(assignment.notes);

        if (parsed.targetScheduleId !== schedule.id) {
          return rows;
        }

        const employee = employeeMap[assignment.employeeId];

        if (!employee || employee.scheduleId === schedule.id) {
          return rows;
        }

        const homeSchedule = getScheduleById(snapshot, employee.scheduleId);
        const existingDates = rows[employee.id]?.mutualDates ?? [];

        rows[employee.id] = {
          rowId: `mut:${schedule.id}:${employee.id}`,
          sourceEmployeeId: employee.id,
          name: employee.name,
          role: `${employee.role} · Mutual from ${homeSchedule.name}`,
          competencyIds: employee.competencyIds,
          mutualDates: existingDates.includes(assignment.date)
            ? existingDates
            : [...existingDates, assignment.date].sort(),
        };

        return rows;
      }, {}),
  ).sort((left, right) => left.name.localeCompare(right.name));

  const rows = [...baseRows, ...borrowedRows, ...mutualRows];
  const orderedIds = scheduleEmployeeOrderBySchedule[schedule.id] ?? [];
  const orderIndex = new Map(orderedIds.map((employeeId, index) => [employeeId, index]));

  return rows
    .map((employee, index) => ({ employee, index }))
    .sort((left, right) => {
      const leftOrder = orderIndex.get(left.employee.sourceEmployeeId);
      const rightOrder = orderIndex.get(right.employee.sourceEmployeeId);

      if (leftOrder !== undefined || rightOrder !== undefined) {
        if (leftOrder === undefined) {
          return 1;
        }

        if (rightOrder === undefined) {
          return -1;
        }

        if (leftOrder !== rightOrder) {
          return leftOrder - rightOrder;
        }
      }

      return left.index - right.index;
    })
    .map((entry) => entry.employee);
}

function getShiftTone(shift: ShiftKind) {
  if (shift === "DAY") {
    return "day";
  }

  if (shift === "NIGHT") {
    return "night";
  }

  return "off";
}

function stripMonthEntries(assignments: Record<string, AssignmentSelection>, monthKey: string) {
  return Object.fromEntries(
    Object.entries(assignments).filter((entry) => !entry[0].includes(`:${monthKey}-`)),
  );
}

function pickMonthEntries(assignments: Record<string, AssignmentSelection>, monthKey: string) {
  return Object.fromEntries(
    Object.entries(assignments).filter((entry) => entry[0].includes(`:${monthKey}-`)),
  );
}

function getCompactCode(code: string) {
  if (code.startsWith("Post ")) {
    return code.replace("Post ", "");
  }

  if (code.startsWith("Dock ")) {
    return code.replace("Dock ", "D");
  }

  if (code.startsWith("Pack ")) {
    return code.replace("Pack ", "PK");
  }

  return code.replace(/\s+/g, "");
}

/** Shortens names on narrow screens while keeping the first name intact. */
function getCompactEmployeeName(name: string) {
  const segments = name.trim().split(/\s+/).filter(Boolean);

  if (segments.length <= 1) {
    return name;
  }

  return `${segments[0]} ${segments[segments.length - 1][0]}.`;
}

function getScheduleAccent(scheduleId: string) {
  const accents = ["#f97316", "#0f766e", "#2563eb", "#be123c", "#7c3aed", "#4d7c0f"];
  let hash = 0;

  for (const character of scheduleId) {
    hash = (hash + character.charCodeAt(0)) % accents.length;
  }

  return accents[hash];
}

function cloneAssignments(assignments: Record<string, AssignmentSelection>) {
  return Object.fromEntries(
    Object.entries(assignments).map(([key, selection]) => [key, { ...selection }]),
  );
}

/**
 * Applies a confirmed save result back into the baseline map without touching
 * any newer browser-only edits that may have happened while the request was in
 * flight.
 */
function applySavedUpdatesToBaseline(
  baselineAssignments: Record<string, AssignmentSelection>,
  savedAssignments: Record<string, AssignmentSelection>,
  savedUpdates: Array<{ scheduleId: string; employeeId: string; date: string }>,
) {
  const nextAssignments = { ...baselineAssignments };

  for (const update of savedUpdates) {
    const key = createAssignmentKey(update.scheduleId, update.employeeId, update.date);
    const savedSelection = savedAssignments[key];

    if (savedSelection) {
      nextAssignments[key] = { ...savedSelection };
      continue;
    }

    delete nextAssignments[key];
  }

  return nextAssignments;
}

function applyStoredUpdatesToAssignments(
  assignments: Record<string, AssignmentSelection>,
  updates: StoredAssignment[],
) {
  const nextAssignments = { ...assignments };

  for (const update of updates) {
    const key = createAssignmentKey(update.scheduleId, update.employeeId, update.date);

    if (!update.competencyId && !update.timeCodeId && !update.notes) {
      delete nextAssignments[key];
      continue;
    }

    nextAssignments[key] = {
      competencyId: update.competencyId,
      timeCodeId: update.timeCodeId,
      notes: update.notes ?? null,
    };
  }

  return nextAssignments;
}

function buildDraftDelta(
  baselineAssignments: Record<string, AssignmentSelection>,
  draftAssignments: Record<string, AssignmentSelection>,
): PersistedDraftAssignments {
  return Array.from(
    new Set([...Object.keys(baselineAssignments), ...Object.keys(draftAssignments)]),
  ).reduce<PersistedDraftAssignments>((delta, key) => {
    const baseline = baselineAssignments[key] ?? null;
    const draft = draftAssignments[key] ?? null;

    if (
      baseline?.competencyId === draft?.competencyId &&
      baseline?.timeCodeId === draft?.timeCodeId &&
      baseline?.notes === draft?.notes
    ) {
      return delta;
    }

    delta[key] = draft ? { ...draft } : null;
    return delta;
  }, {});
}

function persistDraftAssignmentsToStorage(
  baselineAssignments: Record<string, AssignmentSelection>,
  draftAssignments: Record<string, AssignmentSelection>,
) {
  if (typeof window === "undefined") {
    return;
  }

  const delta = buildDraftDelta(baselineAssignments, draftAssignments);

  if (Object.keys(delta).length === 0) {
    window.localStorage.removeItem(STORAGE_KEY);
    return;
  }

  window.localStorage.setItem(STORAGE_KEY, JSON.stringify(delta));
}

/** Applies a nullable assignment delta to a copy of an assignment map. */
function applyAssignmentDelta(
  assignments: Record<string, AssignmentSelection>,
  delta: PersistedDraftAssignments,
) {
  const nextAssignments = { ...assignments };

  for (const [key, selection] of Object.entries(delta)) {
    if (selection) {
      nextAssignments[key] = { ...selection };
    } else {
      delete nextAssignments[key];
    }
  }

  return nextAssignments;
}

/** Small display helper for schedule header and set messages. */
function formatShortDate(isoDate: string) {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${isoDate}T00:00:00Z`));
}

function formatMonthDateRange(monthDays: Array<{ date: string; dayNumber: number }>) {
  const firstDay = monthDays[0];

  if (!firstDay) {
    return "";
  }

  const firstDate = new Date(`${firstDay.date}T00:00:00Z`);
  return new Intl.DateTimeFormat("en-US", {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(firstDate);
}

function formatStaffCount(value: number) {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/** "Mon 7 – Sun 13 Sep", collapsing the month when both ends share it. */
function formatWeekRange(week: ScheduleWeek) {
  const start = new Date(`${week.start}T00:00:00Z`);
  const end = new Date(`${week.end}T00:00:00Z`);
  const sameMonth = week.start.slice(0, 7) === week.end.slice(0, 7);
  const dayOnly = new Intl.DateTimeFormat("en-US", { day: "numeric", timeZone: "UTC" });
  const dayAndMonth = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

  return `${(sameMonth ? dayOnly : dayAndMonth).format(start)} – ${dayAndMonth.format(end)}`;
}

/**
 * Today in the business timezone, resolved after mount. The server renders the
 * grid too, and a date computed during render would differ from the client's
 * across a midnight boundary, so the marker is applied on the client only.
 */
function useBusinessToday() {
  const [today, setToday] = useState<string | null>(null);

  useEffect(() => {
    setToday(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: "America/Edmonton",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date()),
    );
  }, []);

  return today;
}

function getDefaultSelection(_shiftKind: ShiftKind, _timeCodes: TimeCode[]): AssignmentSelection {
  return {
    competencyId: null,
    timeCodeId: null,
    notes: null,
  };
}

function getSelectionForCell(
  scheduleId: string,
  employeeId: string,
  date: string,
  shiftKind: ShiftKind,
  assignments: Record<string, AssignmentSelection>,
  timeCodes: TimeCode[],
) {
  const key = createAssignmentKey(scheduleId, employeeId, date);

  if (key in assignments) {
    return assignments[key];
  }

  return getDefaultSelection(shiftKind, timeCodes);
}

function isCompetency(competency: Competency | undefined): competency is Competency {
  return Boolean(competency);
}

/**
 * `T` cells often carry a numeric training/reference note. Showing the first
 * three digits directly in the cell keeps the schedule readable without
 * forcing leaders to open the note every time.
 */
function getTimeCodeDisplayCode(timeCode: TimeCode | undefined, notes: string | null) {
  const baseCode = timeCode?.code ?? "";

  if (baseCode.trim().toUpperCase() !== "T") {
    return baseCode;
  }

  const noteDigits = notes?.match(/\d/g)?.slice(0, 3).join("") ?? "";
  return noteDigits ? `${baseCode}${noteDigits}` : baseCode;
}

function isOvertimeManagedSelection(selection: AssignmentSelection) {
  return Boolean(selection.notes?.startsWith("OT|"));
}

function isEmptyAssignmentSelection(selection: AssignmentSelection) {
  return !selection.competencyId && !selection.timeCodeId && !(selection.notes?.trim().length ?? 0);
}

function isTemporaryLoanManagedSelection(selection: AssignmentSelection) {
  return Boolean(parseTemporaryLoanAssignmentNote(selection.notes).loanId);
}

function getScheduleCellComment({
  notes,
  employeeName,
  employeeId,
  scheduleId,
  employeeMap,
  scheduleNameMap,
}: {
  notes: string | null;
  employeeName: string;
  employeeId: string;
  scheduleId: string;
  employeeMap: Record<string, Employee>;
  scheduleNameMap: Record<string, string>;
}) {
  const parsedLoan = parseTemporaryLoanAssignmentNote(notes);

  if (parsedLoan.loanId) {
    const sourceScheduleName = parsedLoan.sourceScheduleId
      ? scheduleNameMap[parsedLoan.sourceScheduleId] ?? "their home shift"
      : "their home shift";
    const targetScheduleName = parsedLoan.targetScheduleId
      ? scheduleNameMap[parsedLoan.targetScheduleId] ?? "the target shift"
      : "the target shift";

    return parsedLoan.role === "source"
      ? `${employeeName} is loaned to ${targetScheduleName}.`
      : `${employeeName} is loaned from ${sourceScheduleName}.`;
  }

  const parsedMutual = parseMutualAssignmentNote(notes);

  if (parsedMutual.partnerEmployeeId) {
    const partnerName = employeeMap[parsedMutual.partnerEmployeeId]?.name ?? "their mutual partner";
    const isBorrowedMutualCell = employeeMap[employeeId]?.scheduleId !== scheduleId;

    return isBorrowedMutualCell
      ? `${employeeName} covering ${partnerName} via mutual`
      : `${partnerName} covering ${employeeName} via mutual`;
  }

  const parsedOvertime = parseOvertimeAssignmentNote(notes);

  if (parsedOvertime.claimantEmployeeId) {
    const claimantName = employeeMap[parsedOvertime.claimantEmployeeId]?.name ?? employeeName;
    const swapName = parsedOvertime.swapEmployeeId ? employeeMap[parsedOvertime.swapEmployeeId]?.name : null;

    return swapName
      ? `${claimantName} is covering overtime via competency swap with ${swapName}.`
      : `${claimantName} is covering overtime.`;
  }

  return notes ?? undefined;
}

function getSelectionCode(
  selection: AssignmentSelection,
  competencyMap: Record<string, Competency>,
  timeCodeMap: Record<string, TimeCode>,
) {
  const parsedLoan = parseTemporaryLoanAssignmentNote(selection.notes);

  if (parsedLoan.role === "source") {
    return "LN";
  }

  if (selection.timeCodeId) {
    return getTimeCodeDisplayCode(timeCodeMap[selection.timeCodeId], selection.notes);
  }

  if (selection.competencyId) {
    return getCompactCode(competencyMap[selection.competencyId]?.code ?? "");
  }

  return "";
}

/** Fisher-Yates shuffle used only for internal auto-fill worker ordering. */
function shuffleArray<T>(items: T[]) {
  const nextItems = [...items];

  for (let index = nextItems.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [nextItems[index], nextItems[swapIndex]] = [nextItems[swapIndex], nextItems[index]];
  }

  return nextItems;
}

function buildSingleSetAutofillPlan({
  schedule,
  setDays,
  assignments,
  occupiedAssignments,
  competencies,
  timeCodes,
}: {
  schedule: Schedule;
  setDays: Array<{ date: string }>;
  assignments: Record<string, AssignmentSelection>;
  occupiedAssignments: Record<string, AssignmentSelection>;
  competencies: Competency[];
  timeCodes: TimeCode[];
}) {
  // The auto-fill helper only touches fully blank workers so it never rewrites
  // a planner's partially curated set.
  const nextAssignments = { ...assignments };
  const nextOccupiedAssignments = { ...occupiedAssignments };
  const setLength = setDays.length;

  if (setLength === 0) {
    return {
      nextAssignments,
      assignedWorkers: 0,
      assignedCells: 0,
      unresolvedCompetencies: 0,
    };
  }

  const missingCellsByCompetency = new Map<string, number>();

  for (const competency of competencies) {
    let filledCells = 0;

    for (const day of setDays) {
      for (const employee of schedule.employees) {
        const shiftKind = shiftForDate(schedule, day.date);
          const selection = getSelectionForCell(
            schedule.id,
            employee.id,
            day.date,
            shiftKind,
            nextOccupiedAssignments,
            timeCodes,
          );

        if (selection.competencyId === competency.id) {
          filledCells += 1;
        }
      }
    }

    missingCellsByCompetency.set(
      competency.id,
      Math.max(0, competency.requiredStaff * setLength - filledCells),
    );
  }

  const fullyBlankWorkers = schedule.employees.filter((employee) =>
    setDays.every((day) => {
      const shiftKind = shiftForDate(schedule, day.date);
      const selection = getSelectionForCell(
        schedule.id,
        employee.id,
        day.date,
        shiftKind,
        nextOccupiedAssignments,
        timeCodes,
      );
      return !selection.competencyId && !selection.timeCodeId;
    }),
  );
  const shuffledBlankWorkers = shuffleArray(fullyBlankWorkers);

  let assignedWorkers = 0;
  let assignedCells = 0;

  for (const employee of shuffledBlankWorkers) {
    const availableCompetencyIds = employee.competencyIds
      .map((competencyId) => ({
        competencyId,
        missingCells: missingCellsByCompetency.get(competencyId) ?? 0,
      }))
      .filter((entry) => entry.missingCells > 0)
      .map((entry) => entry.competencyId);

    if (availableCompetencyIds.length === 0) {
      continue;
    }

    const bestCompetencyId =
      availableCompetencyIds[Math.floor(Math.random() * availableCompetencyIds.length)];

    for (const day of setDays) {
      const key = createAssignmentKey(schedule.id, employee.id, day.date);
      const nextSelection = {
        competencyId: bestCompetencyId,
        timeCodeId: null,
        notes: null,
      };
      nextAssignments[key] = nextSelection;
      nextOccupiedAssignments[key] = nextSelection;
      assignedCells += 1;
    }

    assignedWorkers += 1;
    missingCellsByCompetency.set(
      bestCompetencyId,
      Math.max(0, (missingCellsByCompetency.get(bestCompetencyId) ?? 0) - setLength),
    );
  }

  const unresolvedCompetencies = Array.from(missingCellsByCompetency.values()).filter((value) => value > 0).length;

  return {
    nextAssignments,
    assignedWorkers,
    assignedCells,
    unresolvedCompetencies,
  };
}

function buildSetAutofillPlan({
  schedule,
  setDays,
  assignments,
  occupiedAssignments,
  competencies,
  timeCodes,
}: {
  schedule: Schedule;
  setDays: Array<{ date: string }>;
  assignments: Record<string, AssignmentSelection>;
  occupiedAssignments: Record<string, AssignmentSelection>;
  competencies: Competency[];
  timeCodes: TimeCode[];
}) {
  /**
   * Auto-fill intentionally uses a randomized choice among still-needed
   * competencies. That makes it more flexible, but it also means one pass can
   * land on a suboptimal combination even when another valid fill exists.
   *
   * To make the tool more robust without touching any manually entered cells,
   * we retry from the exact same untouched baseline up to ten times and keep
   * the best result we found.
   */
  const maxAttempts = 10;
  let bestPlan = buildSingleSetAutofillPlan({
    schedule,
    setDays,
    assignments,
    occupiedAssignments,
    competencies,
    timeCodes,
  });

  for (let attempt = 1; attempt < maxAttempts; attempt += 1) {
    if (bestPlan.unresolvedCompetencies === 0) {
      break;
    }

    const candidatePlan = buildSingleSetAutofillPlan({
      schedule,
      setDays,
      assignments,
      occupiedAssignments,
      competencies,
      timeCodes,
    });

    const shouldReplace =
      candidatePlan.unresolvedCompetencies < bestPlan.unresolvedCompetencies ||
      (candidatePlan.unresolvedCompetencies === bestPlan.unresolvedCompetencies &&
        candidatePlan.assignedWorkers > bestPlan.assignedWorkers) ||
      (candidatePlan.unresolvedCompetencies === bestPlan.unresolvedCompetencies &&
        candidatePlan.assignedWorkers === bestPlan.assignedWorkers &&
        candidatePlan.assignedCells > bestPlan.assignedCells);

    if (shouldReplace) {
      bestPlan = candidatePlan;
    }
  }

  return bestPlan;
}

export function MonthlyScheduler({
  initialSnapshot,
  initialScheduleEmployeeOrderBySchedule,
  canEdit,
  canManageSetBuilder,
  canManageSubSchedules,
  canSwitchSchedule,
  forcedScheduleId,
  initialSelectedScheduleId,
  scopeToggle = null,
}: {
  initialSnapshot: SchedulePageSnapshot;
  initialScheduleEmployeeOrderBySchedule: Record<string, string[]>;
  canEdit: boolean;
  canManageSetBuilder: boolean;
  /** Workers may not open a sub-schedule, so they get no create or manage entries. */
  canManageSubSchedules: boolean;
  canSwitchSchedule: boolean;
  forcedScheduleId: string | null;
  initialSelectedScheduleId?: string | null;
  /** My schedule / Team, rendered by the page so the grid stays unaware of it. */
  scopeToggle?: ReactNode;
}) {
  // `baselineAssignments` tracks the last server-confirmed state. `draftAssignments`
  // layers in local edits and set actions until auto-save confirms them or the user reverts.
  const router = useRouter();
  const navigateToScheduleRoute = useCallback((href: string) => {
    window.location.assign(href);
  }, []);
  const [snapshot, setSnapshot] = useState(initialSnapshot);
  const [selectedScheduleId, setSelectedScheduleId] = useState(
    resolveInitialScheduleSelection(initialSnapshot, forcedScheduleId, initialSelectedScheduleId),
  );
  const [search, setSearch] = useState("");
  const [selectedCompetencyFilter, setSelectedCompetencyFilter] = useState("all");
  const businessToday = useBusinessToday();
  const [viewMode, setViewMode] = useState<ScheduleViewMode>("month");
  const [selectedWeekKey, setSelectedWeekKey] = useState<string | null>(null);
  const [baselineAssignments, setBaselineAssignments] = useState(() =>
    cloneAssignments(initialSnapshot.assignmentIndex),
  );
  const [draftAssignments, setDraftAssignments] = useState(() =>
    cloneAssignments(initialSnapshot.assignmentIndex),
  );
  const [autosaveState, setAutosaveState] = useState<AutosaveState>({
    status: "idle",
    message: "",
  });
  const [statusMessage, setStatusMessage] = useState("");
  const [selectedCell, setSelectedCell] = useState<SelectedCell | null>(null);
  const [editorCell, setEditorCell] = useState<SelectedCell | null>(null);
  const [selectedSetAnchorDate, setSelectedSetAnchorDate] = useState<string | null>(null);
  const [selectedCoverageCompetencyId, setSelectedCoverageCompetencyId] = useState<string | null>(null);
  const [copiedSetTemplate, setCopiedSetTemplate] = useState<CopiedSetTemplate | null>(null);
  const [copiedColumnTemplate, setCopiedColumnTemplate] = useState<CopiedColumnTemplate | null>(
    readCopiedColumnTemplateFromStorage,
  );
  const [dragRange, setDragRange] = useState<DragRange | null>(null);
  const [scheduleEmployeeOrderBySchedule, setScheduleEmployeeOrderBySchedule] = useState<Record<string, string[]>>(
    initialScheduleEmployeeOrderBySchedule,
  );
  const [isDraftHydrated, setIsDraftHydrated] = useState(false);
  const [isMonthLoading, startMonthTransition] = useTransition();
  const [isSavingTransition, startSaveTransition] = useTransition();
  const [, startRouteRefreshTransition] = useTransition();
  const [activeSaveCount, setActiveSaveCount] = useState(0);
  const [isUpdatingSetCompletion, startSetCompletionTransition] = useTransition();
  const [isSetCompletionWarningOpen, setIsSetCompletionWarningOpen] = useState(false);
  const [isTemporaryLoanModalOpen, setIsTemporaryLoanModalOpen] = useState(false);
  // The set builder is always mounted (so it never "pops" in) and starts collapsed.
  const [isSetBuilderCollapsed, setIsSetBuilderCollapsed] = useState(true);
  // Filters start collapsed too.
  const [isToolbarCollapsed, setIsToolbarCollapsed] = useState(true);
  const [loanCancelTarget, setLoanCancelTarget] = useState<LoanCancelTarget | null>(null);
  const [isLoanTransition, startLoanTransition] = useTransition();
  const [isShiftOrderModalOpen, setIsShiftOrderModalOpen] = useState(false);
  const [isSavingShiftOrder, startShiftOrderTransition] = useTransition();
  const isSaving = isSavingTransition || activeSaveCount > 0;
  const isScheduleLocked = isSaving || isUpdatingSetCompletion || isLoanTransition || isSavingShiftOrder;
  const deferredSearch = useDeferredValue(search.trim().toLowerCase());
  const latestAutoSaveTokenRef = useRef(0);
  const baselineAssignmentsRef = useRef(baselineAssignments);
  const draftAssignmentsRef = useRef(draftAssignments);
  const activeSaveCountRef = useRef(0);
  const preserveLocalBaselineUntilRef = useRef(0);
  const autosaveStatusResetTimerRef = useRef<number | null>(null);
  const scheduleTopScrollRef = useRef<HTMLDivElement | null>(null);
  const scheduleBodyScrollRef = useRef<HTMLElement | null>(null);
  const scheduleGridRef = useRef<HTMLDivElement | null>(null);
  const [scheduleScrollProxyWidth, setScheduleScrollProxyWidth] = useState(0);
  const currentMonth = snapshot.month;

  const competencyMap = useMemo(() => getCompetencyMap(snapshot.competencies), [snapshot.competencies]);
  const timeCodeMap = useMemo(() => getTimeCodeMap(snapshot.timeCodes), [snapshot.timeCodes]);
  const employeeMap = useMemo(() => getEmployeeMap(snapshot.schedules), [snapshot.schedules]);
  const scheduleNameMap = useMemo(
    () => Object.fromEntries(snapshot.schedules.map((schedule) => [schedule.id, schedule.name])),
    [snapshot.schedules],
  );
  const projectedAssignmentIndex = snapshot.projectedAssignmentIndex;
  const effectiveAssignments = useMemo(() => {
    const nextAssignments = { ...draftAssignments };

    for (const [key, assignment] of Object.entries(projectedAssignmentIndex)) {
      nextAssignments[key] = {
        competencyId: assignment.competencyId,
        timeCodeId: assignment.timeCodeId,
        notes: assignment.notes ?? null,
      };
    }

    return nextAssignments;
  }, [draftAssignments, projectedAssignmentIndex]);
  const effectiveAssignmentsByScheduleDate = useMemo(() => {
    const index: Record<string, Array<{ employeeId: string; selection: AssignmentSelection }>> = {};

    for (const [key, selection] of Object.entries(effectiveAssignments)) {
      const parsed = parseAssignmentKey(key);

      if (!parsed) {
        continue;
      }

      const bucketKey = `${parsed.scheduleId}:${parsed.date}`;
      index[bucketKey] ??= [];
      index[bucketKey].push({
        employeeId: parsed.employeeId,
        selection,
      });
    }

    return index;
  }, [effectiveAssignments]);
  const overtimeClaimsByScheduleDateCompetency = useMemo(() => {
    const index: Record<string, OvertimeClaim[]> = {};

    for (const claim of snapshot.overtimeClaims) {
      if (!claim.scheduleId || !claim.competencyId) {
        continue;
      }

      const bucketKey = `${claim.scheduleId}:${claim.date}:${claim.competencyId}`;
      index[bucketKey] ??= [];
      index[bucketKey].push(claim);
    }

    return index;
  }, [snapshot.overtimeClaims]);
  const overtimeClaimKeysByScheduleDateCompetency = useMemo(() => {
    const index: Record<string, Set<string>> = {};

    for (const claim of snapshot.overtimeClaims) {
      if (!claim.scheduleId || !claim.competencyId) {
        continue;
      }

      const bucketKey = `${claim.scheduleId}:${claim.date}:${claim.competencyId}`;
      index[bucketKey] ??= new Set<string>();
      index[bucketKey].add(`${claim.employeeId}:${claim.date}:${claim.competencyId}`);
    }

    return index;
  }, [snapshot.overtimeClaims]);
  const manualEntryTimeCodes = useMemo(
    () => getManualEntryTimeCodes(snapshot.timeCodes),
    [snapshot.timeCodes],
  );
  const monthDays = useMemo(() => getMonthDays(currentMonth), [currentMonth]);
  const extendedMonthDays = useMemo(() => getExtendedMonthDays(currentMonth), [currentMonth]);
  const weeks = useMemo(() => getWeeksForMonth(currentMonth), [currentMonth]);
  const activeWeekIndex = useMemo(() => {
    if (weeks.length === 0) {
      return -1;
    }

    const chosen = selectedWeekKey ? weeks.findIndex((week) => week.key === selectedWeekKey) : -1;

    if (chosen >= 0) {
      return chosen;
    }

    const todayWeek = findWeekIndexForDate(weeks, businessToday);
    return todayWeek >= 0 ? todayWeek : 0;
  }, [businessToday, selectedWeekKey, weeks]);
  const activeWeek = activeWeekIndex >= 0 ? weeks[activeWeekIndex] : null;
  /**
   * The array the grid actually renders. Everything that resolves a column
   * index back to a date — the header, the rows, and the drag-release handler
   * — has to read this same array, or a drag in week view would write to the
   * dates sitting at those indexes in the month.
   */
  const gridDays = useMemo<GridDay[]>(
    () => (viewMode === "week" && activeWeek ? activeWeek.days : monthDays),
    [activeWeek, monthDays, viewMode],
  );
  const activeSchedule = getScheduleById(snapshot, selectedScheduleId);
  const activeScheduleId = activeSchedule?.id ?? "";
  const activeScheduleCompetencies = useMemo(
    () =>
      activeSchedule
        ? snapshot.competencies.filter((competency) => activeSchedule.competencyIds.includes(competency.id))
        : [],
    [activeSchedule, snapshot.competencies],
  );
  useEffect(() => {
    if (
      selectedCompetencyFilter !== "all" &&
      !activeScheduleCompetencies.some((competency) => competency.id === selectedCompetencyFilter)
    ) {
      setSelectedCompetencyFilter("all");
    }
  }, [activeScheduleCompetencies, selectedCompetencyFilter]);
  const selectedSetDays = useMemo(
    () => (activeSchedule ? getWorkedSetDays(activeSchedule, extendedMonthDays, selectedSetAnchorDate) : []),
    [activeSchedule, extendedMonthDays, selectedSetAnchorDate],
  );
  const completedSetDates = useMemo(
    () =>
      activeSchedule
        ? snapshot.selectedScheduleId === activeSchedule.id
          ? new Set(snapshot.completedSetDateKeys)
          : getCompletedSetDatesForMonth(snapshot.completedSets, activeSchedule.id, monthDays)
        : new Set<string>(),
    [activeSchedule, monthDays, snapshot.completedSetDateKeys, snapshot.completedSets, snapshot.selectedScheduleId],
  );
  const isSelectedSetComplete =
    activeSchedule && selectedSetDays.length > 0
      ? isCompletedSetRange(
          snapshot.completedSets,
          activeSchedule.id,
          selectedSetDays[0].date,
          selectedSetDays[selectedSetDays.length - 1].date,
        )
      : false;
  const canPasteSet =
    copiedSetTemplate !== null &&
    copiedSetTemplate.scheduleId === activeScheduleId &&
    copiedSetTemplate.setLength === selectedSetDays.length &&
    selectedSetDays.length > 0 &&
    !isSelectedSetComplete &&
    copiedSetTemplate.sourceStartDate !== selectedSetDays[0]?.date;
  const selectedColumnDate =
    selectedSetAnchorDate && monthDays.some((day) => day.date === selectedSetAnchorDate)
      ? selectedSetAnchorDate
      : null;
  const canPasteColumn =
    copiedColumnTemplate !== null &&
    copiedColumnTemplate.scheduleId === activeScheduleId &&
    selectedColumnDate !== null &&
    copiedColumnTemplate.sourceDate !== selectedColumnDate &&
    !completedSetDates.has(selectedColumnDate);
  const competencyCoverage = useMemo(() => {
    if (!activeSchedule) {
      return {};
    }

    return activeScheduleCompetencies.reduce<Record<string, CoverageSummary>>((map, competency) => {
      let filledCells = 0;
      let hasOvertime = false;
      const missingDates: string[] = [];

      for (const day of selectedSetDays) {
        let filledOnDate = 0;
        const scheduleDateKey = `${activeSchedule.id}:${day.date}`;
        const claimBucketKey = `${scheduleDateKey}:${competency.id}`;
        const overtimeClaimKeys = overtimeClaimKeysByScheduleDateCompetency[claimBucketKey];

        for (const { employeeId, selection } of effectiveAssignmentsByScheduleDate[scheduleDateKey] ?? []) {

          // Count any assignment on this competency — including a same-shift
          // overtime competency swap (an OT| cell sitting on the worker's own
          // row). Cells that already have a matching overtime-claim row are
          // skipped here and counted in the claim loop below, so no double count.
          if (
            selection.competencyId !== competency.id ||
            overtimeClaimKeys?.has(`${employeeId}:${day.date}:${selection.competencyId}`)
          ) {
            continue;
          }

          filledCells += 1;
          filledOnDate += 1;
        }

        for (const claim of overtimeClaimsByScheduleDateCompetency[claimBucketKey] ?? []) {
          const claimEmployee = employeeMap[claim.employeeId];

          // Any overtime claim covering this competency fills the post — including
          // a same-shift competency swap. Only borrowed (other-shift) coverage is
          // flagged as overtime; a same-shift swap is a normal fill.
          filledCells += 1;
          filledOnDate += 1;

          if (claimEmployee?.scheduleId !== activeSchedule.id) {
            hasOvertime = true;
          }
        }

        if (filledOnDate < competency.requiredStaff) {
          missingDates.push(day.date);
        }
      }

      const requiredCells = competency.requiredStaff * selectedSetDays.length;
      const assignedPeople = selectedSetDays.length > 0 ? filledCells / selectedSetDays.length : 0;

      map[competency.id] = {
        filledCells,
        requiredCells,
        assignedPeople,
        requiredStaff: competency.requiredStaff,
        hasOvertime,
        isUnderstaffed: selectedSetDays.length === 0 || filledCells < requiredCells,
        missingDates,
      };

      return map;
    }, {});
  }, [
    activeSchedule,
    activeScheduleCompetencies,
    effectiveAssignmentsByScheduleDate,
    employeeMap,
    overtimeClaimKeysByScheduleDateCompetency,
    overtimeClaimsByScheduleDateCompetency,
    selectedSetDays,
  ]);
  const unfilledSetCompetencies = useMemo<UnfilledSetCompetency[]>(
    () =>
      activeScheduleCompetencies
        .map((competency) => {
          const coverage = competencyCoverage[competency.id];
          const missingCells = coverage ? Math.max(0, coverage.requiredCells - coverage.filledCells) : 0;

          return {
            id: competency.id,
            code: competency.code,
            label: competency.label,
            missingCells,
            missingDates: coverage?.missingDates ?? [],
          };
        })
        .filter((competency) => competency.missingCells > 0),
    [activeScheduleCompetencies, competencyCoverage],
  );
  const fullyBlankSetWorkers = useMemo(() => {
    if (!activeSchedule || selectedSetDays.length === 0) {
      return [];
    }

    return activeSchedule.employees.filter((employee) =>
      selectedSetDays.every((day) => {
        const shiftKind = shiftForDate(activeSchedule, day.date);
        const selection = getSelectionForCell(
          activeSchedule.id,
          employee.id,
          day.date,
          shiftKind,
          effectiveAssignments,
          snapshot.timeCodes,
        );

        return !selection.competencyId && !selection.timeCodeId;
      }),
    );
  }, [activeSchedule, effectiveAssignments, selectedSetDays, snapshot.timeCodes]);
  const displayEmployees = useMemo<DisplayEmployee[]>(
    () =>
      activeSchedule
        ? buildDisplayEmployeesForSchedule({
            schedule: activeSchedule,
            snapshot,
            employeeMap,
            currentMonth,
            scheduleEmployeeOrderBySchedule,
          })
        : [],
    [activeSchedule, currentMonth, employeeMap, scheduleEmployeeOrderBySchedule, snapshot],
  );
  if (!activeSchedule) {
    return (
      <section className="panel-frame">
        <WorkspaceMilestone month={currentMonth} count={0} />
        <div className="panel-heading">
          <h1 className="panel-title">Schedule</h1>
        </div>

        <div className="workspace-toolbar workspace-toolbar--personnel">
          <p className="toolbar-status">No shifts available.</p>
        </div>
      </section>
    );
  }

  const visibleEmployees = useMemo(
    () =>
      displayEmployees.filter((employee) => {
        if (
          selectedCompetencyFilter !== "all" &&
          !employee.competencyIds.includes(selectedCompetencyFilter)
        ) {
          return false;
        }

        if (!deferredSearch) {
          return true;
        }

        return `${employee.name} ${employee.role}`.toLowerCase().includes(deferredSearch);
      }),
    [deferredSearch, displayEmployees, selectedCompetencyFilter],
  );
  const displayEmployeeMap = useMemo(
    () => Object.fromEntries(displayEmployees.map((employee) => [employee.sourceEmployeeId, employee])),
    [displayEmployees],
  );

  useEffect(() => {
    const topScroll = scheduleTopScrollRef.current;
    const bodyScroll = scheduleBodyScrollRef.current;
    const grid = scheduleGridRef.current;

    if (!topScroll || !bodyScroll || !grid) {
      return;
    }

    let isSyncing = false;

    const syncWidths = () => {
      setScheduleScrollProxyWidth(grid.scrollWidth);
    };

    const handleTopScroll = () => {
      if (isSyncing) {
        return;
      }

      isSyncing = true;
      bodyScroll.scrollLeft = topScroll.scrollLeft;
      isSyncing = false;
    };

    const handleBodyScroll = () => {
      if (isSyncing) {
        return;
      }

      isSyncing = true;
      topScroll.scrollLeft = bodyScroll.scrollLeft;
      isSyncing = false;
    };

    syncWidths();
    topScroll.scrollLeft = bodyScroll.scrollLeft;

    topScroll.addEventListener("scroll", handleTopScroll);
    bodyScroll.addEventListener("scroll", handleBodyScroll);

    const resizeObserver = new ResizeObserver(() => {
      syncWidths();
      topScroll.scrollLeft = bodyScroll.scrollLeft;
    });

    resizeObserver.observe(grid);
    resizeObserver.observe(bodyScroll);

    return () => {
      topScroll.removeEventListener("scroll", handleTopScroll);
      bodyScroll.removeEventListener("scroll", handleBodyScroll);
      resizeObserver.disconnect();
    };
  }, [currentMonth, visibleEmployees.length]);

  const dirtyUpdates = useMemo(
    () =>
      Array.from(
        new Set([...Object.keys(baselineAssignments), ...Object.keys(draftAssignments)]),
      ).flatMap((key) => {
        const parsed = parseAssignmentKey(key);
        const employee = parsed ? employeeMap[parsed.employeeId] : null;
        const targetSchedule = parsed ? getScheduleById(snapshot, parsed.scheduleId) : null;

        if (!parsed || !employee || !targetSchedule) {
          return [];
        }

        const shiftKind = shiftForDate(targetSchedule, parsed.date);
        const baseline = baselineAssignments[key] ?? { competencyId: null, timeCodeId: null, notes: null };
        const draft = draftAssignments[key] ?? { competencyId: null, timeCodeId: null, notes: null };

        if (
          baseline.competencyId === draft.competencyId &&
          baseline.timeCodeId === draft.timeCodeId &&
          baseline.notes === draft.notes
        ) {
          return [];
        }

        return [
          {
            employeeId: parsed.employeeId,
            scheduleId: parsed.scheduleId,
            date: parsed.date,
            competencyId: draft.competencyId,
            timeCodeId: draft.timeCodeId,
            notes: draft.notes,
            shiftKind,
          },
        ];
      }),
    [baselineAssignments, draftAssignments, employeeMap, snapshot],
  );

  const selectedEmployee = selectedCell ? displayEmployeeMap[selectedCell.employeeId] ?? null : null;
  const editorEmployee = editorCell ? displayEmployeeMap[editorCell.employeeId] ?? null : null;
  const editorCellLocked = editorCell ? completedSetDates.has(editorCell.date) : false;
  const editorShiftKind =
    editorCell && activeSchedule ? shiftForDate(activeSchedule, editorCell.date) : "OFF";
  const editorSelection =
    editorCell && editorEmployee
      ? getSelectionForCell(
          activeSchedule.id,
          editorEmployee.sourceEmployeeId,
          editorCell.date,
          editorShiftKind,
          effectiveAssignments,
          snapshot.timeCodes,
        )
      : { competencyId: null, timeCodeId: null, notes: null };
  // For generated cells (mutual / loan / overtime) show the friendly comment in
  // the modal instead of the raw metadata note, read-only.
  const editorIsGeneratedNote =
    Boolean(parseMutualAssignmentNote(editorSelection.notes).partnerEmployeeId) ||
    Boolean(parseTemporaryLoanAssignmentNote(editorSelection.notes).loanId) ||
    Boolean(parseOvertimeAssignmentNote(editorSelection.notes).claimantEmployeeId);
  const editorReadOnlyComment =
    editorCell && editorEmployee && editorIsGeneratedNote
      ? getScheduleCellComment({
          notes: editorSelection.notes,
          employeeName: editorEmployee.name,
          employeeId: editorCell.employeeId,
          scheduleId: activeSchedule.id,
          employeeMap,
          scheduleNameMap,
        }) ?? null
      : null;
  const editorClearDisabledReason = isOvertimeManagedSelection(editorSelection)
    ? "This cell came from an overtime posting. Release it from the Overtime page instead of clearing it here."
    : isTemporaryLoanManagedSelection(editorSelection)
    ? "This cell came from a temporary loan. Cancel the temporary loan instead of editing it directly."
    : null;
  const editorEmployeeCompetencies = editorEmployee
    ? editorEmployee.competencyIds
        .filter((competencyId) => activeSchedule?.competencyIds.includes(competencyId))
        .map((competencyId) => competencyMap[competencyId])
        .filter(isCompetency)
    : [];
  const highlightedMissingDates = useMemo(
    () =>
      selectedCoverageCompetencyId
        ? new Set(competencyCoverage[selectedCoverageCompetencyId]?.missingDates ?? [])
        : new Set<string>(),
    [competencyCoverage, selectedCoverageCompetencyId],
  );
  const activeDirtyUpdates = useMemo(
    () =>
      dirtyUpdates.filter(
        (update) =>
          update.scheduleId === activeSchedule.id &&
          displayEmployeeMap[update.employeeId] &&
          monthDays.some((day) => day.date === update.date),
      ),
    [dirtyUpdates, displayEmployeeMap, monthDays],
  );
  const hasActiveChanges = activeDirtyUpdates.length > 0;
  const saveActiveScheduleDrafts = useCallback(
    async ({
      reason,
      updates,
      draftSnapshot,
    }: SaveActiveScheduleDraftsOptions) => {
      if (!canEdit) {
        return true;
      }

      const scheduledUpdates = updates?.map((update) => ({ ...update })) ?? activeDirtyUpdates.map((update) => ({ ...update }));

      if (scheduledUpdates.length === 0) {
        showAutosaveState({ status: "idle", message: "" });
        return true;
      }

      const scheduledDraftAssignments = draftSnapshot ? cloneAssignments(draftSnapshot) : cloneAssignments(draftAssignments);
      const autoSaveToken = latestAutoSaveTokenRef.current + 1;
      const discardedProtectedClearKeys = new Set<string>();
      const discardOvertimeManagedClearDrafts = () => {
        const protectedClearKeys = scheduledUpdates.flatMap((update) => {
          const key = createAssignmentKey(update.scheduleId, update.employeeId, update.date);
          const baselineSelection = baselineAssignmentsRef.current[key];
          const draftSelection: AssignmentSelection = {
            competencyId: update.competencyId,
            timeCodeId: update.timeCodeId,
            notes: update.notes ?? null,
          };

          return baselineSelection &&
            isOvertimeManagedSelection(baselineSelection) &&
            isEmptyAssignmentSelection(draftSelection)
            ? [key]
            : [];
        });

        if (protectedClearKeys.length === 0) {
          return 0;
        }

        protectedClearKeys.forEach((key) => discardedProtectedClearKeys.add(key));

        setDraftAssignments((current) => {
          const nextAssignments = { ...current };

          for (const key of protectedClearKeys) {
            const baselineSelection = baselineAssignmentsRef.current[key];

            if (baselineSelection) {
              nextAssignments[key] = { ...baselineSelection };
              continue;
            }

            delete nextAssignments[key];
          }

          draftAssignmentsRef.current = nextAssignments;
          persistDraftAssignmentsToStorage(baselineAssignmentsRef.current, nextAssignments);
          return nextAssignments;
        });

        return protectedClearKeys.length;
      };

      latestAutoSaveTokenRef.current = autoSaveToken;
      showAutosaveState({
        status: "saving",
        message: reason === "navigation" ? "Autosaving before leaving..." : "Autosaving...",
      });
      setStatusMessage(
        `Saving ${scheduledUpdates.length} change${scheduledUpdates.length === 1 ? "" : "s"}...`,
      );

      const result = await runTrackedAssignmentSave({
        scheduleId: activeSchedule.id,
        updates: scheduledUpdates,
      });

      if (result.ok) {
        protectLocalBaselineFromStaleSnapshots();
        setBaselineAssignments((current) =>
          applySavedUpdatesToBaseline(current, scheduledDraftAssignments, scheduledUpdates),
        );
      }

      const discardedProtectedDrafts =
        !result.ok && result.message.startsWith(OVERTIME_DIRECT_CLEAR_ERROR_PREFIX)
          ? discardOvertimeManagedClearDrafts()
          : 0;
      const didRecoverProtectedDrafts = discardedProtectedDrafts > 0;
      const hasRemainingChangesAfterRecovery =
        didRecoverProtectedDrafts &&
        scheduledUpdates.some(
          (update) => !discardedProtectedClearKeys.has(createAssignmentKey(update.scheduleId, update.employeeId, update.date)),
        );

      if (latestAutoSaveTokenRef.current === autoSaveToken) {
        setStatusMessage(
          result.ok
            ? "Changes saved automatically."
            : didRecoverProtectedDrafts
            ? `Discarded ${discardedProtectedDrafts} stale overtime draft ${
                discardedProtectedDrafts === 1 ? "cell" : "cells"
              }. Release overtime from the Overtime page before clearing those cells.`
            : result.message,
        );
        showAutosaveState(
          result.ok
            ? { status: "saved", message: "Saved automatically." }
            : didRecoverProtectedDrafts
            ? {
                status: hasRemainingChangesAfterRecovery ? "pending" : "saved",
                message: hasRemainingChangesAfterRecovery
                  ? "Autosave draft cleaned up. Saving remaining changes..."
                  : "Autosave draft cleaned up.",
              }
            : { status: "error", message: "Autosave failed." },
          result.ok || (didRecoverProtectedDrafts && !hasRemainingChangesAfterRecovery),
        );
      }

      return result.ok || (didRecoverProtectedDrafts && !hasRemainingChangesAfterRecovery);
    },
    [activeDirtyUpdates, activeSchedule.id, canEdit, draftAssignments],
  );
  const saveBeforeWorkspaceNavigation = useCallback(async () => {
    if (!hasActiveChanges) {
      return true;
    }

    return saveActiveScheduleDrafts({ reason: "navigation" });
  }, [hasActiveChanges, saveActiveScheduleDrafts]);

  useWorkspaceNavigationGuard(canEdit && hasActiveChanges ? saveBeforeWorkspaceNavigation : null);
  const activeShiftOrderEmployees = useMemo<ShiftOrderEmployee[]>(() => {
    const orderedIds = scheduleEmployeeOrderBySchedule[activeSchedule.id] ?? [];
    const orderIndex = new Map(orderedIds.map((employeeId, index) => [employeeId, index]));

    return activeSchedule.employees
      .map((employee, index) => ({ employee, index }))
      .sort((left, right) => {
        const leftOrder = orderIndex.get(left.employee.id);
        const rightOrder = orderIndex.get(right.employee.id);

        if (leftOrder !== undefined || rightOrder !== undefined) {
          if (leftOrder === undefined) {
            return 1;
          }

          if (rightOrder === undefined) {
            return -1;
          }

          if (leftOrder !== rightOrder) {
            return leftOrder - rightOrder;
          }
        }

        return left.index - right.index;
      })
      .map(({ employee }) => ({
        id: employee.id,
        name: employee.name,
        role: employee.role,
      }));
  }, [activeSchedule, scheduleEmployeeOrderBySchedule]);

  const getProjectedAssignmentForCell = useCallback(
    (employeeId: string, date: string) =>
      projectedAssignmentIndex[createAssignmentKey(activeSchedule.id, employeeId, date)] ?? null,
    [activeSchedule.id, projectedAssignmentIndex],
  );

  const gridColumns = useMemo(
    () =>
      viewMode === "week"
        ? `var(--schedule-name-column-width, 7.75rem) repeat(${gridDays.length}, minmax(var(--schedule-week-day-column-width, 7rem), 1fr))`
        : `var(--schedule-name-column-width, 7.75rem) repeat(${gridDays.length}, minmax(var(--schedule-day-column-width, 1.72rem), 1fr))`,
    [gridDays.length, viewMode],
  );
  const rowVirtualizer = useVirtualizer({
    count: visibleEmployees.length,
    getScrollElement: () => scheduleBodyScrollRef.current,
    estimateSize: () => SCHEDULE_ROW_HEIGHT_PX,
    overscan: 8,
  });
  const virtualRows = rowVirtualizer.getVirtualItems();

  useEffect(() => {
    if (!forcedScheduleId || selectedScheduleId === forcedScheduleId) {
      return;
    }

    setSelectedScheduleId(forcedScheduleId);
  }, [forcedScheduleId, selectedScheduleId]);

  useEffect(() => {
    baselineAssignmentsRef.current = baselineAssignments;
  }, [baselineAssignments]);

  useEffect(() => {
    draftAssignmentsRef.current = draftAssignments;
  }, [draftAssignments]);

  useEffect(() => {
    activeSaveCountRef.current = activeSaveCount;
  }, [activeSaveCount]);

  useEffect(
    () => () => {
      if (autosaveStatusResetTimerRef.current !== null) {
        window.clearTimeout(autosaveStatusResetTimerRef.current);
      }
    },
    [],
  );

  function protectLocalBaselineFromStaleSnapshots() {
    preserveLocalBaselineUntilRef.current = Date.now() + STALE_SNAPSHOT_PROTECTION_MS;
  }

  async function runTrackedAssignmentSave(input: SaveAssignmentsInput) {
    activeSaveCountRef.current += 1;
    setActiveSaveCount((current) => current + 1);

    try {
      return await saveAssignments(input);
    } finally {
      activeSaveCountRef.current = Math.max(0, activeSaveCountRef.current - 1);
      setActiveSaveCount((current) => Math.max(0, current - 1));
    }
  }

  function showAutosaveState(nextState: AutosaveState, autoHide = false) {
    if (autosaveStatusResetTimerRef.current !== null) {
      window.clearTimeout(autosaveStatusResetTimerRef.current);
      autosaveStatusResetTimerRef.current = null;
    }

    setAutosaveState(nextState);

    if (!autoHide) {
      return;
    }

    autosaveStatusResetTimerRef.current = window.setTimeout(() => {
      setAutosaveState({ status: "idle", message: "" });
      autosaveStatusResetTimerRef.current = null;
    }, AUTO_SAVE_SUCCESS_VISIBLE_MS);
  }

  function refreshScheduleRoute() {
    startRouteRefreshTransition(() => {
      router.refresh();
    });
  }

  useEffect(() => {
    const nextAssignments = cloneAssignments(initialSnapshot.assignmentIndex);
    const currentBaselineAssignments = baselineAssignmentsRef.current;
    const currentDraftAssignments = draftAssignmentsRef.current;
    const unsavedDraftDelta = buildDraftDelta(currentBaselineAssignments, currentDraftAssignments);
    const shouldProtectLocalBaseline =
      activeSaveCountRef.current > 0 || Date.now() < preserveLocalBaselineUntilRef.current;
    const locallyConfirmedDelta = shouldProtectLocalBaseline
      ? buildDraftDelta(nextAssignments, currentBaselineAssignments)
      : {};
    const mergedBaselineAssignments = applyAssignmentDelta(nextAssignments, locallyConfirmedDelta);

    setSnapshot(initialSnapshot);
    setSelectedScheduleId((current) =>
      forcedScheduleId && initialSnapshot.schedules.some((schedule) => schedule.id === forcedScheduleId)
        ? forcedScheduleId
        : initialSnapshot.selectedScheduleId &&
          initialSnapshot.schedules.some((schedule) => schedule.id === initialSnapshot.selectedScheduleId)
        ? initialSnapshot.selectedScheduleId
        : initialSnapshot.schedules.some((schedule) => schedule.id === current)
        ? current
        : resolveInitialScheduleSelection(initialSnapshot, forcedScheduleId, initialSelectedScheduleId),
    );
    setBaselineAssignments(mergedBaselineAssignments);
    setDraftAssignments(() =>
      applyAssignmentDelta(mergedBaselineAssignments, unsavedDraftDelta),
    );
    setStatusMessage("");
    setDragRange(null);

    /**
     * Do not eagerly clear the active selection/editor state here.
     *
     * Why: autosave revalidates `/schedule`, which produces a fresh
     * `initialSnapshot` even when the user is still working in the same month.
     * If we always null out the editor on every incoming snapshot, an open cell
     * modal closes as soon as another save finishes in the background.
     *
     * Instead, we preserve the current UI target and let the narrower
     * visibility/completion effects below decide whether that cell is still
     * valid in the refreshed month data.
     */
  }, [forcedScheduleId, initialSelectedScheduleId, initialSnapshot]);

  useEffect(() => {
    if (!selectedCell) {
      return;
    }

    const employeeStillVisible = displayEmployees.some(
      (employee) => employee.sourceEmployeeId === selectedCell.employeeId,
    );
    // gridDays so switching to a week that excludes the cell drops the
    // selection rather than leaving it highlighted off-screen. In month view
    // gridDays is monthDays, so this is the same check it always was.
    const dateStillVisible = gridDays.some((day) => day.date === selectedCell.date);

    if (!employeeStillVisible || !dateStillVisible) {
      setSelectedCell(null);
    }
  }, [displayEmployees, gridDays, selectedCell]);

  /**
   * Drag indexes are columns in the rendered grid, so a grid that changes
   * shape underneath an in-flight drag would resolve them against the wrong
   * dates. Switching view or week drops the drag instead.
   */
  useEffect(() => {
    setDragRange(null);
  }, [viewMode, activeWeek?.key]);

  useEffect(() => {
    if (!editorCell) {
      return;
    }

    const employeeStillVisible = displayEmployees.some(
      (employee) => employee.sourceEmployeeId === editorCell.employeeId,
    );
    const dateStillVisible = gridDays.some((day) => day.date === editorCell.date);

    if (!employeeStillVisible || !dateStillVisible) {
      setEditorCell(null);
    }
  }, [displayEmployees, editorCell, gridDays]);


  useEffect(() => {
    if (!selectedSetAnchorDate || monthDays.some((day) => day.date === selectedSetAnchorDate)) {
      return;
    }

    setSelectedSetAnchorDate(null);
    setSelectedCoverageCompetencyId(null);
  }, [monthDays, selectedSetAnchorDate]);

  useEffect(() => {
    const savedDrafts = window.localStorage.getItem(STORAGE_KEY);

    if (savedDrafts) {
      try {
        const parsed = JSON.parse(savedDrafts) as PersistedDraftAssignments;
        setDraftAssignments((current) => {
          const next = { ...current };

          for (const [key, selection] of Object.entries(parsed)) {
            if (selection) {
              next[key] = selection;
            } else {
              delete next[key];
            }
          }

          return next;
        });
      } catch {
        window.localStorage.removeItem(STORAGE_KEY);
      }
    }

    setIsDraftHydrated(true);
  }, []);

  useEffect(() => {
    setScheduleEmployeeOrderBySchedule(initialScheduleEmployeeOrderBySchedule);
  }, [initialScheduleEmployeeOrderBySchedule]);

  useEffect(() => {
    if (!isDraftHydrated) {
      return;
    }

    const timer = window.setTimeout(() => {
      persistDraftAssignmentsToStorage(baselineAssignments, draftAssignments);
    }, 160);

    return () => window.clearTimeout(timer);
  }, [baselineAssignments, draftAssignments, isDraftHydrated]);

  useEffect(() => {
    // Treat an open cell editor like an in-progress edit session: keep the
    // draft local, then autosave once the modal closes.
    if (!canEdit || isSaving || !isDraftHydrated || !hasActiveChanges || editorCell) {
      return;
    }

    const scheduledUpdates = activeDirtyUpdates.map((update) => ({ ...update }));
    const scheduledDraftAssignments = cloneAssignments(draftAssignments);
    showAutosaveState({
      status: "pending",
      message: "Autosave pending...",
    });

    const timer = window.setTimeout(() => {
      startSaveTransition(async () => {
        await saveActiveScheduleDrafts({
          reason: "auto",
          updates: scheduledUpdates,
          draftSnapshot: scheduledDraftAssignments,
        });
      });
    }, AUTO_SAVE_DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [
    activeDirtyUpdates,
    canEdit,
    draftAssignments,
    editorCell,
    hasActiveChanges,
    isDraftHydrated,
    isSaving,
    saveActiveScheduleDrafts,
  ]);

  useEffect(() => {
    if (autosaveState.status !== "pending") {
      return;
    }

    if (editorCell || !hasActiveChanges) {
      showAutosaveState({ status: "idle", message: "" });
    }
  }, [autosaveState.status, editorCell, hasActiveChanges]);

  useEffect(() => {
    function handlePointerUp() {
      if (!dragRange) {
        return;
      }

      const startIndex = Math.min(dragRange.startIndex, dragRange.currentIndex);
      const endIndex = Math.max(dragRange.startIndex, dragRange.currentIndex);

      if (endIndex > startIndex) {
        // gridDays, not monthDays: the drag indexes are columns in the grid
        // that is currently rendered, which in week view is seven days.
        const rangeDates = gridDays
          .slice(startIndex, endIndex + 1)
          .filter((day) => !day.isOutsideMonth)
          .map((day) => day.date)
          .filter((date) => !completedSetDates.has(date));

        startTransition(() => {
          setDraftAssignments((current) => {
            const nextAssignments = { ...current };

            for (const date of rangeDates) {
              const employee = employeeMap[dragRange.employeeId];
              const employeeSchedule = employee ? getScheduleById(snapshot, employee.scheduleId) : null;

              if (!employee || !employeeSchedule) {
                continue;
              }

              const shiftKind = shiftForDate(employeeSchedule, date);
              const defaultSelection = getDefaultSelection(shiftKind, snapshot.timeCodes);
              const key = createAssignmentKey(activeSchedule.id, dragRange.employeeId, date);

              if (
                defaultSelection.competencyId === dragRange.selection.competencyId &&
                defaultSelection.timeCodeId === dragRange.selection.timeCodeId &&
                defaultSelection.notes === dragRange.selection.notes
              ) {
                delete nextAssignments[key];
                continue;
              }

              nextAssignments[key] = {
                ...dragRange.selection,
              };
            }

            return nextAssignments;
          });
          setStatusMessage(
            rangeDates.length > 0
              ? `Copied assignment across ${rangeDates.length} days`
              : "Completed set columns are locked. Reopen the set to edit.",
          );
        });
      }

      setDragRange(null);
    }

    window.addEventListener("pointerup", handlePointerUp);

    return () => window.removeEventListener("pointerup", handlePointerUp);
  }, [completedSetDates, dragRange, employeeMap, gridDays, snapshot, snapshot.timeCodes]);

  // Crosshair: tint the hovered cell's column header (date) and row header
  // (worker name) with the same tone as the hovered cell. Done imperatively so
  // hovering never triggers a re-render of the (large) grid.
  useEffect(() => {
    const grid = scheduleGridRef.current;
    if (!grid) {
      return;
    }

    const COL_CLASS = "day-header--xhover";
    const ROW_CLASS = "employee-cell--xhover";

    const clearHover = () => {
      grid.querySelectorAll(`.${COL_CLASS}, .${ROW_CLASS}`).forEach((element) => {
        element.classList.remove(COL_CLASS, ROW_CLASS);
      });
    };

    const handleOver = (event: Event) => {
      const target = event.target as HTMLElement | null;
      const cell = target?.closest<HTMLElement>(".shift-cell");
      clearHover();

      if (!cell) {
        return;
      }

      const date = cell.dataset.date;
      if (date) {
        grid.querySelector(`.day-header[data-date="${date}"]`)?.classList.add(COL_CLASS);
      }

      cell.closest(".schedule-grid-row")?.querySelector(".employee-cell")?.classList.add(ROW_CLASS);
    };

    grid.addEventListener("mouseover", handleOver);
    grid.addEventListener("mouseleave", clearHover);

    return () => {
      grid.removeEventListener("mouseover", handleOver);
      grid.removeEventListener("mouseleave", clearHover);
    };
  }, []);

  useEffect(() => {
    function handleEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setEditorCell(null);
      }
    }

    window.addEventListener("keydown", handleEscape);
    return () => window.removeEventListener("keydown", handleEscape);
  }, []);

  function handleAssignmentChange(employeeId: string, date: string, selection: AssignmentSelection) {
    if (isScheduleLocked) {
      return;
    }

    const projectedAssignment = getProjectedAssignmentForCell(employeeId, date);

    if (projectedAssignment) {
      setStatusMessage(getProjectedCellMessage(projectedAssignment));
      return;
    }

    const employee = employeeMap[employeeId];
    const employeeSchedule = employee ? getScheduleById(snapshot, employee.scheduleId) : null;

    if (!employee || !employeeSchedule) {
      return;
    }

    const shiftKind = shiftForDate(employeeSchedule, date);
    const defaultSelection = getDefaultSelection(shiftKind, snapshot.timeCodes);
    const currentSelection = getSelectionForCell(
      activeSchedule.id,
      employeeId,
      date,
      shiftKind,
      draftAssignments,
      snapshot.timeCodes,
    );
    const key = createAssignmentKey(activeSchedule.id, employeeId, date);
    const shouldResetToDefault =
      defaultSelection.competencyId === selection.competencyId &&
      defaultSelection.timeCodeId === selection.timeCodeId &&
      defaultSelection.notes === selection.notes;

    if (shouldResetToDefault && isOvertimeManagedSelection(currentSelection)) {
      setStatusMessage(
        "Overtime-filled cells must be released from the Overtime page before they can be cleared here.",
      );
      return;
    }

    startTransition(() => {
      setDraftAssignments((current) => {
        const nextAssignments = { ...current };

        if (shouldResetToDefault) {
          delete nextAssignments[key];
          return nextAssignments;
        }

        nextAssignments[key] = selection;
        return nextAssignments;
      });
      setStatusMessage("Draft updated locally");
    });
  }

  const handleCellPointerDown = useCallback(
    (employeeId: string, date: string, dayIndex: number, selection: AssignmentSelection) => {
      if (isScheduleLocked) {
        return;
      }

      if (getProjectedAssignmentForCell(employeeId, date)) {
        return;
      }

      if (canManageSetBuilder) {
        setSelectedSetAnchorDate(date);
        setSelectedCoverageCompetencyId(null);
      }

      setSelectedCell({ employeeId, date });
      setDragRange({
        employeeId,
        startIndex: dayIndex,
        currentIndex: dayIndex,
        selection,
      });
    },
    [canManageSetBuilder, getProjectedAssignmentForCell, isScheduleLocked],
  );

  const handleDragHover = useCallback(
    (employeeId: string, dayIndex: number) => {
      if (isScheduleLocked) {
        return;
      }

      setDragRange((current) => {
        if (!current || current.employeeId !== employeeId || current.currentIndex === dayIndex) {
          return current;
        }

        return {
          ...current,
          currentIndex: dayIndex,
        };
      });
    },
    [isScheduleLocked],
  );

  const handleCellClick = useCallback(
    (cell: { employeeId: string; date: string }) => {
      if (!canEdit || isScheduleLocked) {
        return;
      }

      if (canManageSetBuilder) {
        setSelectedSetAnchorDate(cell.date);
        setSelectedCoverageCompetencyId(null);
      }

      if (completedSetDates.has(cell.date)) {
        setStatusMessage(
          "This week is locked. Reopen the set to edit shifts — you can still add a note.",
        );
      }

      const projectedAssignment = getProjectedAssignmentForCell(cell.employeeId, cell.date);

      if (projectedAssignment) {
        setStatusMessage(getProjectedCellMessage(projectedAssignment));
        return;
      }

      const clickedEmployee = displayEmployeeMap[cell.employeeId] ?? null;
      const clickedShiftKind = shiftForDate(activeSchedule, cell.date);
      const clickedSelection = getSelectionForCell(
        activeSchedule.id,
        cell.employeeId,
        cell.date,
        clickedShiftKind,
        effectiveAssignments,
        snapshot.timeCodes,
      );
      const parsedLoan = parseTemporaryLoanAssignmentNote(clickedSelection.notes);

      if (parsedLoan.loanId) {
        setLoanCancelTarget({
          loanId: parsedLoan.loanId,
          employeeName: clickedEmployee?.name ?? "This worker",
          sourceScheduleName: parsedLoan.sourceScheduleId
            ? scheduleNameMap[parsedLoan.sourceScheduleId] ?? "their home shift"
            : "their home shift",
          targetScheduleName: parsedLoan.targetScheduleId
            ? scheduleNameMap[parsedLoan.targetScheduleId] ?? "the target shift"
            : "the target shift",
          date: cell.date,
        });
        setEditorCell(null);
        return;
      }

      setSelectedCell(cell);
      setEditorCell(cell);
    },
    [
      activeSchedule,
      canEdit,
      canManageSetBuilder,
      completedSetDates,
      displayEmployeeMap,
      effectiveAssignments,
      getProjectedAssignmentForCell,
      isScheduleLocked,
      scheduleNameMap,
      snapshot.timeCodes,
    ],
  );
  function navigateToScheduleMonth(nextMonth: string) {
    const tap = navigationTime();
    startMonthTransition(async () => {
      const savedDrafts = await saveActiveScheduleDrafts({ reason: "navigation" });

      if (!savedDrafts) {
        return;
      }

      persistDraftAssignmentsToStorage(baselineAssignmentsRef.current, draftAssignmentsRef.current);
      setStatusMessage("Changing month");
      beginNavigation("/schedule", "month", true, tap);
      navigateToScheduleRoute(`/schedule?month=${nextMonth}&schedule=${selectedScheduleId}`);
    });
  }

  function saveBulkAssignmentUpdates(updates: StoredAssignment[], successMessage: string) {
    if (!canEdit || isScheduleLocked || updates.length === 0) {
      return;
    }

    const scheduledUpdates = updates.map((update) => ({ ...update }));
    const autoSaveToken = latestAutoSaveTokenRef.current + 1;

    latestAutoSaveTokenRef.current = autoSaveToken;

    startSaveTransition(async () => {
      if (latestAutoSaveTokenRef.current === autoSaveToken) {
        setStatusMessage(
          `Saving ${scheduledUpdates.length} pasted cell${scheduledUpdates.length === 1 ? "" : "s"}...`,
        );
      }

      const result = await runTrackedAssignmentSave({
        scheduleId: activeSchedule.id,
        updates: scheduledUpdates,
      });

      if (result.ok) {
        protectLocalBaselineFromStaleSnapshots();
        setBaselineAssignments((current) => applyStoredUpdatesToAssignments(current, scheduledUpdates));
      }

      if (latestAutoSaveTokenRef.current === autoSaveToken) {
        setStatusMessage(result.ok ? successMessage : result.message);
      }
    });
  }

  async function saveActiveDraftsBeforeLoan() {
    return saveActiveScheduleDrafts({ reason: "bulk-action" });
  }

  function handleCreateTemporaryLoan(input: {
    employeeId: string;
    targetScheduleId: string;
    competencyId: string;
    dates: string[];
  }) {
    if (!canEdit || isScheduleLocked) {
      return;
    }

    startLoanTransition(async () => {
      const savedDrafts = await saveActiveDraftsBeforeLoan();

      if (!savedDrafts) {
        return;
      }

      setStatusMessage("Creating temporary loan...");
      const result = await createTemporaryLoan(input);
      setStatusMessage(result.message);

      if (!result.ok) {
        return;
      }

      setIsTemporaryLoanModalOpen(false);
      setSelectedCell(null);
      setEditorCell(null);
      refreshScheduleRoute();
    });
  }

  function handleCancelTemporaryLoan() {
    if (!loanCancelTarget || !canEdit || isScheduleLocked) {
      return;
    }

    const loanId = loanCancelTarget.loanId;

    startLoanTransition(async () => {
      const savedDrafts = await saveActiveDraftsBeforeLoan();

      if (!savedDrafts) {
        return;
      }

      setStatusMessage("Cancelling temporary loan...");
      const result = await cancelTemporaryLoan({ loanId });
      setStatusMessage(result.message);

      if (!result.ok) {
        return;
      }

      setLoanCancelTarget(null);
      setSelectedCell(null);
      setEditorCell(null);
      refreshScheduleRoute();
    });
  }

  function handleSaveShiftOrder(employeeIds: string[]) {
    if (!canManageSetBuilder || isScheduleLocked) {
      return;
    }

    const nextOrder = Array.from(new Set(employeeIds));

    setScheduleEmployeeOrderBySchedule((current) => ({
      ...current,
      [activeSchedule.id]: nextOrder,
    }));
    setIsShiftOrderModalOpen(false);

    startShiftOrderTransition(async () => {
      setStatusMessage("Saving shift display order...");
      const result = await saveScheduleEmployeeOrder({
        scheduleId: activeSchedule.id,
        employeeIds: nextOrder,
      });

      setStatusMessage(result.message);

      if (!result.ok) {
        setScheduleEmployeeOrderBySchedule(initialScheduleEmployeeOrderBySchedule);
        return;
      }

      refreshScheduleRoute();
    });
  }

  function completeSelectedSet(nextIsComplete: boolean) {
    if (isScheduleLocked || !canEdit || !canManageSetBuilder || selectedSetDays.length === 0) {
      return;
    }

    const startDate = selectedSetDays[0].date;
    const endDate = selectedSetDays[selectedSetDays.length - 1].date;

    startSetCompletionTransition(async () => {
      /**
       * Completing a set causes the page to revalidate from Supabase. If we let
       * that happen while there are still unsaved local draft cells, the fresh
       * server snapshot will not include those browser-only edits and they will
       * appear to "turn into OFF". Saving first keeps time codes and
       * competencies in sync with the completion toggle.
       */
      if (activeDirtyUpdates.length > 0) {
        const saveResult = await runTrackedAssignmentSave({
          scheduleId: activeSchedule.id,
          updates: activeDirtyUpdates,
        });

        setStatusMessage(saveResult.message);

        if (!saveResult.ok) {
          return;
        }

        protectLocalBaselineFromStaleSnapshots();
        setBaselineAssignments(cloneAssignments(draftAssignments));
      }

      const result = await setScheduleSetCompletion({
        scheduleId: activeSchedule.id,
        month: currentMonth,
        startDate,
        endDate,
        isComplete: nextIsComplete,
      });

      setStatusMessage(result.message);

      if (!result.ok) {
        return;
      }

      const removedClaims = snapshot.overtimeClaims.filter(
        (claim): claim is (typeof snapshot.overtimeClaims)[number] & { scheduleId: string } =>
          claim.scheduleId === activeSchedule.id &&
          claim.date >= startDate &&
          claim.date <= endDate,
      );
      const removedClaimKeys = new Set(
        removedClaims.map((claim) => createAssignmentKey(claim.scheduleId, claim.employeeId, claim.date)),
      );

      startTransition(() => {
        setSnapshot((current) => ({
          ...current,
          completedSets: toggleCompletedSetEntries(
            current.completedSets,
            activeSchedule.id,
            startDate,
            endDate,
            nextIsComplete,
          ),
          overtimeClaims: nextIsComplete
            ? current.overtimeClaims
            : current.overtimeClaims.filter(
                (claim) =>
                  claim.scheduleId !== activeSchedule.id ||
                  claim.date < startDate ||
                  claim.date > endDate,
              ),
        }));

        if (!nextIsComplete && removedClaimKeys.size > 0) {
          setBaselineAssignments((current) => {
            const next = { ...current };
            removedClaimKeys.forEach((key) => delete next[key]);
            return next;
          });
          setDraftAssignments((current) => {
            const next = { ...current };
            removedClaimKeys.forEach((key) => delete next[key]);
            return next;
          });
        }
      });
    });
  }

  function handleSetCompletion() {
    if (isScheduleLocked || !canEdit || !canManageSetBuilder || selectedSetDays.length === 0) {
      return;
    }

    const nextIsComplete = !isSelectedSetComplete;

    if (nextIsComplete && unfilledSetCompetencies.length > 0) {
      setIsSetCompletionWarningOpen(true);
      return;
    }

    completeSelectedSet(nextIsComplete);
  }

  function handleConfirmSetCompletionWarning() {
    setIsSetCompletionWarningOpen(false);
    completeSelectedSet(true);
  }

  function handleAutofillSet() {
    if (isScheduleLocked || !canEdit || !canManageSetBuilder || selectedSetDays.length === 0 || isSelectedSetComplete) {
      return;
    }

    const plan = buildSetAutofillPlan({
      schedule: activeSchedule,
      setDays: selectedSetDays,
      assignments: draftAssignments,
      occupiedAssignments: effectiveAssignments,
      competencies: activeScheduleCompetencies,
      timeCodes: snapshot.timeCodes,
    });

    if (plan.assignedWorkers === 0) {
      setStatusMessage(
        fullyBlankSetWorkers.length === 0
          ? "No fully blank workers available in this set."
          : "No qualified blank workers could fill the remaining post requirements.",
      );
      return;
    }

    startTransition(() => {
      setDraftAssignments(plan.nextAssignments);
      setStatusMessage(
        plan.unresolvedCompetencies > 0
          ? `Auto-filled ${plan.assignedWorkers} worker${plan.assignedWorkers === 1 ? "" : "s"} across ${plan.assignedCells} cells. ${plan.unresolvedCompetencies} post requirement${plan.unresolvedCompetencies === 1 ? "" : "s"} still short.`
          : `Auto-filled ${plan.assignedWorkers} worker${plan.assignedWorkers === 1 ? "" : "s"} across ${plan.assignedCells} cells.`,
      );
    });
  }

  function handleCopySet() {
    if (isScheduleLocked || !canManageSetBuilder || selectedSetDays.length === 0 || !isSelectedSetComplete) {
      return;
    }

    const selectionsByEmployeeId = Object.fromEntries(
      activeSchedule.employees.map((employee) => [
        employee.id,
        selectedSetDays.map((day) =>
          getSelectionForCell(
            activeSchedule.id,
            employee.id,
            day.date,
            shiftForDate(activeSchedule, day.date),
            draftAssignments,
            snapshot.timeCodes,
          ),
        ),
      ]),
    );

    setCopiedSetTemplate({
      scheduleId: activeSchedule.id,
      sourceStartDate: selectedSetDays[0].date,
      setLength: selectedSetDays.length,
      selectionsByEmployeeId,
    });
    setStatusMessage("Set copied. Select another set on this shift to paste it.");
  }

  function handlePasteSet() {
    if (isScheduleLocked || !canEdit || !canManageSetBuilder || !copiedSetTemplate || !canPasteSet) {
      return;
    }

    const pasteUpdates = activeSchedule.employees.flatMap<StoredAssignment>((employee) => {
      const copiedSelections = copiedSetTemplate.selectionsByEmployeeId[employee.id];

      if (!copiedSelections) {
        return [];
      }

      return selectedSetDays.map((day, index) => {
        if (getProjectedAssignmentForCell(employee.id, day.date)) {
          return null;
        }

        const copiedSelection =
          copiedSelections[index] ?? getDefaultSelection(shiftForDate(activeSchedule, day.date), snapshot.timeCodes);

        return {
          employeeId: employee.id,
          scheduleId: activeSchedule.id,
          date: day.date,
          competencyId: copiedSelection.competencyId,
          timeCodeId: copiedSelection.timeCodeId,
          notes: copiedSelection.notes ?? null,
          shiftKind: shiftForDate(activeSchedule, day.date),
        };
      }).filter(Boolean) as StoredAssignment[];
    });
    const successMessage = `Pasted set onto ${formatShortDate(selectedSetDays[0].date)}-${formatShortDate(
      selectedSetDays[selectedSetDays.length - 1].date,
    )} and saved.`;

    startTransition(() => {
      setDraftAssignments((current) => applyStoredUpdatesToAssignments(current, pasteUpdates));
      setStatusMessage(successMessage.replace(" and saved.", "."));
    });

    saveBulkAssignmentUpdates(pasteUpdates, successMessage);
  }

  function handleCopyColumn() {
    if (isScheduleLocked || !canManageSetBuilder) {
      return;
    }

    if (!selectedColumnDate) {
      setStatusMessage("Select a date column first, then copy it.");
      return;
    }

    const selectionsByEmployeeId = Object.fromEntries(
      activeSchedule.employees.map((employee) => [
        employee.id,
        getSelectionForCell(
          activeSchedule.id,
          employee.id,
          selectedColumnDate,
          shiftForDate(activeSchedule, selectedColumnDate),
          draftAssignments,
          snapshot.timeCodes,
        ),
      ]),
    );

    const nextTemplate = {
      scheduleId: activeSchedule.id,
      sourceDate: selectedColumnDate,
      selectionsByEmployeeId,
    };

    setCopiedColumnTemplate(nextTemplate);
    persistCopiedColumnTemplateToStorage(nextTemplate);
    setStatusMessage(`Column copied from ${formatShortDate(selectedColumnDate)}.`);
  }

  function handlePasteColumn() {
    if (isScheduleLocked || !canEdit || !canManageSetBuilder) {
      return;
    }

    if (!copiedColumnTemplate) {
      setStatusMessage("Copy a column before pasting.");
      return;
    }

    if (!selectedColumnDate) {
      setStatusMessage("Select a target date column first, then paste.");
      return;
    }

    if (copiedColumnTemplate.scheduleId !== activeScheduleId) {
      setStatusMessage("Copied columns can only be pasted within the same shift.");
      return;
    }

    if (copiedColumnTemplate.sourceDate === selectedColumnDate) {
      setStatusMessage("Select a different target date before pasting this column.");
      return;
    }

    if (completedSetDates.has(selectedColumnDate)) {
      setStatusMessage("Completed set columns are locked. Reopen the set before pasting.");
      return;
    }

    if (!canPasteColumn) {
      setStatusMessage("This column cannot be pasted here.");
      return;
    }

    const pasteUpdates = activeSchedule.employees.flatMap<StoredAssignment>((employee) => {
      if (getProjectedAssignmentForCell(employee.id, selectedColumnDate)) {
        return [];
      }

      const copiedSelection = copiedColumnTemplate.selectionsByEmployeeId[employee.id];
      const nextSelection =
        copiedSelection ??
        getDefaultSelection(shiftForDate(activeSchedule, selectedColumnDate), snapshot.timeCodes);

      return [{
        employeeId: employee.id,
        scheduleId: activeSchedule.id,
        date: selectedColumnDate,
        competencyId: nextSelection.competencyId,
        timeCodeId: nextSelection.timeCodeId,
        notes: nextSelection.notes ?? null,
        shiftKind: shiftForDate(activeSchedule, selectedColumnDate),
      }];
    });
    const successMessage = `Pasted column onto ${formatShortDate(selectedColumnDate)} and saved.`;

    startTransition(() => {
      setDraftAssignments((current) => applyStoredUpdatesToAssignments(current, pasteUpdates));
      setStatusMessage(successMessage.replace(" and saved.", "."));
    });

    saveBulkAssignmentUpdates(pasteUpdates, successMessage);
  }

  function handleClearSet() {
    if (isScheduleLocked || !canEdit || !canManageSetBuilder || selectedSetDays.length === 0 || isSelectedSetComplete) {
      return;
    }

    startTransition(() => {
      setDraftAssignments((current) => {
        const nextAssignments = { ...current };

        for (const employee of activeSchedule.employees) {
          for (const day of selectedSetDays) {
            delete nextAssignments[createAssignmentKey(activeSchedule.id, employee.id, day.date)];
          }
        }

        return nextAssignments;
      });
      setStatusMessage(
        `Cleared ${activeSchedule.name} set from ${formatShortDate(selectedSetDays[0].date)} to ${formatShortDate(
          selectedSetDays[selectedSetDays.length - 1].date,
        )}.`,
      );
    });
  }

  function handleRetryAutosave() {
    startSaveTransition(async () => {
      await saveActiveScheduleDrafts({ reason: "retry" });
    });
  }

  return (
    <section
      className="panel-frame"
      style={{ "--team-accent": getScheduleAccent(activeSchedule.id) } as CSSProperties}
    >
      {currentMonth === initialSnapshot.month && (visibleEmployees.length === 0 || virtualRows.length > 0) ? (
        <WorkspaceMilestone month={currentMonth} count={visibleEmployees.length} />
      ) : null}
      {autosaveState.status !== "idle" ? (
        <div
          className={`schedule-autosave-modal schedule-autosave-modal--${autosaveState.status}`}
          role="status"
          aria-live="polite"
        >
          <div>
            <strong>{autosaveState.message}</strong>
            {autosaveState.status === "pending" ? <span>Saving 5 seconds after the last edit.</span> : null}
          </div>
          {autosaveState.status === "error" ? (
            <button type="button" className="ghost-button" onClick={handleRetryAutosave}>
              Retry
            </button>
          ) : null}
        </div>
      ) : null}

      <div className={`scheduler-toolbar ${isToolbarCollapsed ? "scheduler-toolbar--collapsed" : ""}`}>
        {scopeToggle}

        <AppDateSelector
          mode="month"
          value={currentMonth}
          label="Schedule month"
          triggerLabel={formatMonthDateRange(monthDays)}
          onChange={navigateToScheduleMonth}
        />

        {/* Only the views that exist. There is no Day view, so no Day tab. */}
        <SegmentedControl
          className="schedule-view-switch"
          label="Schedule view"
          value={viewMode}
          options={[
            { value: "month", label: "Month" },
            { value: "week", label: "Week" },
          ]}
          onChange={(next) => {
            setViewMode(next);

            // Entering week view lands on today's week when the visible month
            // contains today, otherwise on the month's first week.
            if (next === "week" && !selectedWeekKey) {
              const todayWeek = findWeekIndexForDate(weeks, businessToday);
              setSelectedWeekKey(weeks[todayWeek >= 0 ? todayWeek : 0]?.key ?? null);
            }
          }}
        />

        {viewMode === "week" && activeWeek ? (
          <div className="schedule-week-pager">
            <IconButton
              label="Previous week"
              title="Previous week"
              size="sm"
              icon={
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M15 6l-6 6l6 6" />
                </svg>
              }
              disabled={activeWeekIndex <= 0}
              onClick={() => setSelectedWeekKey(weeks[activeWeekIndex - 1]?.key ?? null)}
            />
            <span className="schedule-week-pager__label">{formatWeekRange(activeWeek)}</span>
            <IconButton
              label="Next week"
              title="Next week"
              size="sm"
              icon={
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M9 6l6 6l-6 6" />
                </svg>
              }
              disabled={activeWeekIndex >= weeks.length - 1}
              onClick={() => setSelectedWeekKey(weeks[activeWeekIndex + 1]?.key ?? null)}
            />
          </div>
        ) : null}

        <button
          type="button"
          className="scheduler-toolbar__toggle"
          onClick={() => setIsToolbarCollapsed((current) => !current)}
          aria-expanded={!isToolbarCollapsed}
        >
          <span>Filters</span>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M6 9l6 6l6-6" />
          </svg>
        </button>
        {canSwitchSchedule ? (
          /* The same control the sub-schedule view renders, so there is one
             selector for the page rather than one per renderer. The draft
             save that the shift switcher always ran now gates the switch: a
             failed save returns false and the viewer stays put. */
          <ScheduleContextSelector
            month={currentMonth}
            context={{ kind: "main", scheduleId: selectedScheduleId }}
            schedules={snapshot.schedules}
            subSchedules={snapshot.subSchedules}
            canManageSubSchedules={canManageSubSchedules}
            onBeforeNavigate={async () => {
              const savedDrafts = await saveActiveScheduleDrafts({ reason: "navigation" });

              if (!savedDrafts) {
                return false;
              }

              persistDraftAssignmentsToStorage(
                baselineAssignmentsRef.current,
                draftAssignmentsRef.current,
              );
              setStatusMessage("Changing schedule");
              setSelectedCoverageCompetencyId(null);
              setSelectedCompetencyFilter("all");
              return true;
            }}
          />
        ) : (
          <div className="field field--static">
            <span>Schedule</span>
            <strong>{activeSchedule.name}</strong>
          </div>
        )}

        <label className="field">
          <span>Search employee</span>
          <input
            type="search"
            placeholder="Enter employee name"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </label>

        <label className="field">
          <span>Competency</span>
          <select
            value={selectedCompetencyFilter}
            onChange={(event) => setSelectedCompetencyFilter(event.target.value)}
          >
            <option value="all">All competencies</option>
            {activeScheduleCompetencies.map((competency) => (
              <option key={competency.id} value={competency.id}>
                {competency.code} · {competency.label}
              </option>
            ))}
          </select>
        </label>
        <div className="toolbar-status-wrap">
          {isMonthLoading ? <p className="toolbar-status">Loading month...</p> : null}
          {!isMonthLoading && statusMessage ? <p className="toolbar-status">{statusMessage}</p> : null}
        </div>
        <div className="planner-actions planner-actions--schedule scheduler-toolbar__actions">
          <div className="planner-actions__row planner-actions__row--save">
            {canEdit && canManageSetBuilder ? (
              <IconButton
                className="schedule-temporary-loan-button"
                icon={<TemporaryLoanIcon />}
                label="Temporary loan"
                onClick={() => setIsTemporaryLoanModalOpen(true)}
                disabled={isScheduleLocked}
                title="Temporary loan"
              />
            ) : null}
            {canManageSetBuilder ? (
              <IconButton
                className="schedule-order-button"
                icon={<ShiftOrderIcon />}
                label="Shift order"
                onClick={() => setIsShiftOrderModalOpen(true)}
                disabled={isScheduleLocked}
                title="Shift order"
              />
            ) : null}
            {/* Anchor, not a button: it opens the print route in a new tab.
                It carries the primitive classes so it matches its neighbours. */}
            <a
              href={`/schedule/print?month=${currentMonth}`}
              target="_blank"
              rel="noopener noreferrer"
              className="ui-button ui-button--subtle ui-button--icon schedule-print-button"
              aria-label="Print schedules"
              title="Print schedules"
            >
              <span className="ui-button__label" aria-hidden="true">
                <PrinterIcon />
              </span>
            </a>
          </div>
        </div>
      </div>

      {canManageSetBuilder ? (
        <section
          className={`set-builder ${isSetBuilderCollapsed ? "set-builder--collapsed" : ""}`}
          aria-label="Set builder"
        >
          <div className="set-builder__surface">
            <button
              type="button"
              className="set-builder__toggle"
              onClick={() => setIsSetBuilderCollapsed((current) => !current)}
              aria-expanded={!isSetBuilderCollapsed}
            >
              <span>Set builder</span>
              <svg viewBox="0 0 24 24" aria-hidden="true" className="set-builder__chevron">
                <path d="M6 9l6 6l6-6" />
              </svg>
            </button>
            <div className="set-builder-heading">
              <div className="set-builder-actions">
                <button
                  type="button"
                  className="ghost-button"
                  onClick={handleCopyColumn}
                  disabled={isScheduleLocked}
                >
                  Copy column
                </button>
                <button
                  type="button"
                  className="ghost-button"
                  onClick={handlePasteColumn}
                  disabled={isScheduleLocked || !canEdit}
                >
                  Paste column
                </button>
                <button
                  type="button"
                  className="ghost-button"
                  onClick={handleCopySet}
                  disabled={isScheduleLocked || selectedSetDays.length === 0 || !isSelectedSetComplete}
                >
                  Copy set
                </button>
                <button
                  type="button"
                  className="ghost-button"
                  onClick={handlePasteSet}
                  disabled={isScheduleLocked || !canPasteSet}
                >
                  Paste set
                </button>
                <button
                  type="button"
                  className="ghost-button"
                  onClick={handleClearSet}
                  disabled={isScheduleLocked || selectedSetDays.length === 0 || isSelectedSetComplete}
                >
                  Clear set
                </button>
                <button
                  type="button"
                  className="ghost-button"
                  onClick={handleAutofillSet}
                  disabled={
                    isScheduleLocked ||
                    selectedSetDays.length === 0 ||
                    isSelectedSetComplete ||
                    fullyBlankSetWorkers.length === 0
                  }
                >
                  Auto-fill set
                </button>
                <button
                  type="button"
                  className={`ghost-button ${isSelectedSetComplete ? "ghost-button--active" : ""}`}
                  onClick={handleSetCompletion}
                  disabled={isScheduleLocked || selectedSetDays.length === 0}
                >
                  {isUpdatingSetCompletion
                    ? isSelectedSetComplete
                      ? "Reopening..."
                      : "Completing..."
                    : isSelectedSetComplete
                    ? "Set Complete"
                    : "Mark Set Complete"}
                </button>
              </div>
              <div className="set-builder-legend">
                <span className="set-builder-legend__item">Filled</span>
                <span className="set-builder-legend__item set-builder-legend__item--under">Understaffed</span>
                <span className="set-builder-legend__item set-builder-legend__item--ot">Overtime</span>
              </div>
            </div>

            <div className="set-builder-pills">
              {activeScheduleCompetencies.map((competency) => {
                const coverage = competencyCoverage[competency.id];

                return (
                  <button
                    key={competency.id}
                    type="button"
                    onClick={() =>
                      setSelectedCoverageCompetencyId((current) =>
                        current === competency.id ? null : competency.id,
                      )
                    }
                    className={`set-builder-pill legend-pill legend-pill--${competency.colorToken.toLowerCase()} ${
                      coverage?.isUnderstaffed ? "set-builder-pill--understaffed" : ""
                    } ${coverage?.hasOvertime ? "set-builder-pill--overtime" : ""} ${
                      !coverage?.isUnderstaffed && selectedSetDays.length > 0 ? "set-builder-pill--filled" : ""
                    } ${
                      selectedSetDays.length === 0 ? "set-builder-pill--disabled" : ""
                    } ${selectedCoverageCompetencyId === competency.id ? "set-builder-pill--active" : ""}`}
                    title={`${competency.label} · ${coverage?.filledCells ?? 0}/${coverage?.requiredCells ?? 0} cells filled in this set`}
                    disabled={isScheduleLocked || selectedSetDays.length === 0}
                  >
                    <strong>{getCompactCode(competency.code)}</strong>
                    <span>{formatStaffCount(coverage?.assignedPeople ?? 0)}/{coverage?.requiredStaff ?? competency.requiredStaff}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </section>
      ) : null}

      <div className="schedule-scroll-shell">
        <div
          ref={scheduleTopScrollRef}
          className="schedule-wrap schedule-wrap--top-scroll"
          aria-hidden="true"
        >
          <div className="schedule-wrap__scroll-proxy" style={{ width: scheduleScrollProxyWidth }} />
        </div>

        <section
          ref={scheduleBodyScrollRef}
          className={`schedule-wrap ${isScheduleLocked ? "schedule-wrap--locked" : ""}`}
          aria-label="Monthly schedule grid"
          aria-busy={isScheduleLocked}
        >
          <div ref={scheduleGridRef} className="schedule-grid">
            <div className="schedule-grid__header" style={{ gridTemplateColumns: gridColumns }}>
              <div className="employee-header sticky-column">
                <span>{formatMonthLabel(currentMonth)}</span>
                <strong>Employees</strong>
              </div>

              {gridDays.map((day) => {
                const isSetDay = selectedSetDays.some((setDay) => setDay.date === day.date);
                const isMissingDay = highlightedMissingDates.has(day.date);
                const isCompletedDay = completedSetDates.has(day.date);
                const isToday = day.date === businessToday;

                return (
                  <div
                    key={day.date}
                    data-date={day.date}
                    aria-current={isToday ? "date" : undefined}
                    className={`day-header ${day.isWeekend ? "day-header--weekend" : ""} ${
                      isCompletedDay ? "day-header--completed" : ""
                    } ${
                      selectedSetAnchorDate === day.date ? "day-header--set-anchor" : ""
                    } ${isSetDay ? "day-header--set" : ""} ${isMissingDay ? "day-header--missing" : ""} ${
                      isToday ? "day-header--today" : ""
                    } ${day.isOutsideMonth ? "day-header--outside" : ""}`}
                    title={
                      day.isOutsideMonth
                        ? `${day.dayName} ${day.date} — outside ${formatMonthLabel(currentMonth)}`
                        : isToday
                          ? `${day.dayName} ${day.date} (today)`
                          : `${day.dayName} ${day.date}`
                    }
                    onClick={
                      canManageSetBuilder && !isScheduleLocked && !day.isOutsideMonth
                        ? () => {
                            setSelectedSetAnchorDate(day.date);
                            setSelectedCoverageCompetencyId(null);
                            // Opening the set builder for the clicked week.
                            setIsSetBuilderCollapsed(false);
                          }
                        : undefined
                    }
                  >
                    {/* Month packs 28-31 columns, so the weekday shrinks to one
                        letter; week has the room for the real abbreviation. */}
                    <span>{viewMode === "week" ? day.dayName : day.dayName.slice(0, 1)}</span>
                    <strong>{day.dayNumber}</strong>
                  </div>
                );
              })}
            </div>

            {visibleEmployees.length > 0 ? (
              <div
                className="schedule-grid__rows"
                style={{
                  height: rowVirtualizer.getTotalSize(),
                }}
              >
                {virtualRows.map((virtualRow) => {
                  const employee = visibleEmployees[virtualRow.index];

                  if (!employee) {
                    return null;
                  }

                  return (
                    <EmployeeRow
                      key={employee.rowId}
                      employee={employee}
                      schedule={activeSchedule}
                      gridDays={gridDays}
                      viewMode={viewMode}
                      assignments={effectiveAssignments}
                      projectedAssignmentIndex={projectedAssignmentIndex}
                      competencyMap={competencyMap}
                      timeCodeMap={timeCodeMap}
                      timeCodes={snapshot.timeCodes}
                      employeeMap={employeeMap}
                      scheduleNameMap={scheduleNameMap}
                      completedSetDates={completedSetDates}
                      selectedCell={
                        selectedCell?.employeeId === employee.sourceEmployeeId ? selectedCell : null
                      }
                      dragRange={dragRange?.employeeId === employee.sourceEmployeeId ? dragRange : null}
                      highlightedMissingDates={highlightedMissingDates}
                      selectedCoverageCompetencyId={selectedCoverageCompetencyId}
                      selectedSetDays={selectedSetDays}
                      canEdit={canEdit && !isScheduleLocked}
                      onCellPointerDown={handleCellPointerDown}
                      onDragHover={handleDragHover}
                      onCellClick={handleCellClick}
                      gridColumns={gridColumns}
                      virtualStart={virtualRow.start}
                      virtualSize={virtualRow.size}
                    />
                  );
                })}
              </div>
            ) : (
              <div
                className="empty-state sticky-column"
                style={{ gridColumn: `1 / span ${gridDays.length + 1}` }}
              >
                <strong>No employees matched that search.</strong>
                <span>Try a different name, role, or clear the filter.</span>
              </div>
            )}
          </div>
        </section>
      </div>

      {isSetCompletionWarningOpen && activeSchedule && selectedSetDays.length > 0 ? (
        <SetCompletionWarningModal
          scheduleName={activeSchedule.name}
          dateRange={`${formatShortDate(selectedSetDays[0].date)}-${formatShortDate(
            selectedSetDays[selectedSetDays.length - 1].date,
          )}`}
          unfilledCompetencies={unfilledSetCompetencies}
          onCancel={() => setIsSetCompletionWarningOpen(false)}
          onConfirm={handleConfirmSetCompletionWarning}
          isSubmitting={isUpdatingSetCompletion}
        />
      ) : null}

      {isTemporaryLoanModalOpen ? (
        <TemporaryLoanModal
          schedules={snapshot.schedules}
          competencies={snapshot.competencies}
          monthDays={monthDays}
          defaultTargetScheduleId={activeSchedule.id}
          onCancel={() => setIsTemporaryLoanModalOpen(false)}
          onSubmit={handleCreateTemporaryLoan}
          isSubmitting={isLoanTransition}
        />
      ) : null}

      {loanCancelTarget ? (
        <CancelTemporaryLoanModal
          target={loanCancelTarget}
          onCancel={() => setLoanCancelTarget(null)}
          onConfirm={handleCancelTemporaryLoan}
          isSubmitting={isLoanTransition}
        />
      ) : null}

      {isShiftOrderModalOpen ? (
        <ShiftOrderModal
          scheduleName={activeSchedule.name}
          employees={activeShiftOrderEmployees}
          onCancel={() => setIsShiftOrderModalOpen(false)}
          onSave={handleSaveShiftOrder}
          isSubmitting={isSavingShiftOrder}
        />
      ) : null}

      {canEdit && !isScheduleLocked ? (
        <ScheduleAssignmentModal
          selectedEmployeeName={editorEmployee?.name ?? null}
          selectedDate={editorCell?.date ?? null}
          shiftKind={editorShiftKind}
          selection={editorSelection}
          competencies={editorEmployeeCompetencies}
          timeCodes={manualEntryTimeCodes}
          locked={editorCellLocked}
          readOnlyComment={editorReadOnlyComment}
          clearDisabledReason={editorClearDisabledReason}
          onApply={(selection) => {
            if (!editorCell) {
              return;
            }

            handleAssignmentChange(editorCell.employeeId, editorCell.date, selection);
          }}
          onClear={() => {
            if (!editorCell) {
              return;
            }

            handleAssignmentChange(
              editorCell.employeeId,
              editorCell.date,
              getDefaultSelection(editorShiftKind, snapshot.timeCodes),
            );
            setEditorCell(null);
          }}
          onClose={() => setEditorCell(null)}
        />
      ) : null}
    </section>
  );
}

/**
 * Memoised because the parent re-renders on every pointer move during a
 * drag-select, and on every keystroke in the search box. Every prop it takes is
 * either a primitive or memoised upstream; adding one that is rebuilt per render
 * silently turns the memo off.
 */
const EmployeeRow = memo(function EmployeeRow({
  employee,
  schedule,
  gridDays,
  viewMode,
  assignments,
  projectedAssignmentIndex,
  competencyMap,
  timeCodeMap,
  timeCodes,
  employeeMap,
  scheduleNameMap,
  completedSetDates,
  selectedCell,
  dragRange,
  highlightedMissingDates,
  selectedCoverageCompetencyId,
  selectedSetDays,
  canEdit,
  onCellPointerDown,
  onDragHover,
  onCellClick,
  gridColumns,
  virtualStart,
  virtualSize,
}: {
  employee: DisplayEmployee;
  schedule: Schedule;
  gridDays: GridDay[];
  viewMode: ScheduleViewMode;
  assignments: Record<string, AssignmentSelection>;
  projectedAssignmentIndex: Record<string, StoredAssignment>;
  competencyMap: Record<string, Competency>;
  timeCodeMap: Record<string, TimeCode>;
  timeCodes: TimeCode[];
  employeeMap: Record<string, Employee>;
  scheduleNameMap: Record<string, string>;
  completedSetDates: Set<string>;
  selectedCell: SelectedCell | null;
  dragRange: DragRange | null;
  highlightedMissingDates: Set<string>;
  selectedCoverageCompetencyId: string | null;
  selectedSetDays: Array<{ date: string }>;
  canEdit: boolean;
  onCellPointerDown: (
    employeeId: string,
    date: string,
    dayIndex: number,
    selection: AssignmentSelection,
  ) => void;
  onDragHover: (employeeId: string, dayIndex: number) => void;
  onCellClick: (cell: SelectedCell) => void;
  gridColumns: string;
  virtualStart: number;
  virtualSize: number;
}) {
  const setDates = useMemo(() => new Set(selectedSetDays.map((day) => day.date)), [selectedSetDays]);
  const overtimeDateSet = useMemo(
    () => (employee.overtimeDates ? new Set(employee.overtimeDates) : null),
    [employee.overtimeDates],
  );
  const mutualDateSet = useMemo(
    () => (employee.mutualDates ? new Set(employee.mutualDates) : null),
    [employee.mutualDates],
  );
  const loanDateSet = useMemo(
    () => (employee.loanDates ? new Set(employee.loanDates) : null),
    [employee.loanDates],
  );
  const hasLimitedBorrowedDates = Boolean(overtimeDateSet || mutualDateSet || loanDateSet);
  const isSelectedEmployee = selectedCell?.employeeId === employee.sourceEmployeeId;
  // Built from the name fields rather than the display name, which is
  // "Last, First" and would produce reversed initials.
  const sourceEmployee = employeeMap[employee.sourceEmployeeId];
  const initials = sourceEmployee
    ? deriveInitials(`${sourceEmployee.firstName} ${sourceEmployee.lastName}`.trim())
    : null;

  return (
    <div
      className="schedule-grid-row"
      style={{
        gridTemplateColumns: gridColumns,
        position: "absolute",
        top: 0,
        left: 0,
        width: "100%",
        transform: `translateY(${virtualStart}px)`,
        height: `${virtualSize}px`,
      }}
    >
      <div className={`employee-cell sticky-column ${isSelectedEmployee ? "employee-cell--selected" : ""}`}>
        {initials ? (
          <span className="employee-cell__avatar" aria-hidden="true">
            {initials}
          </span>
        ) : null}
        <div className="employee-cell__main">
          <strong title={employee.name}>
            <span className="employee-name-full">{employee.name}</span>
            <span className="employee-name-compact">{getCompactEmployeeName(employee.name)}</span>
          </strong>
          <span className="employee-cell__role" title={employee.role}>
            {employee.role}
          </span>
        </div>
      </div>

      {gridDays.map((day, dayIndex) => {
        // A week can reach into a month the snapshot never loaded. Those cells
        // are inert rather than empty-and-editable, which would read as "no
        // shift" when the truth is "not loaded".
        const isOutsideMonth = Boolean(day.isOutsideMonth);
        const isBorrowedCellVisible =
          !isOutsideMonth &&
          (!hasLimitedBorrowedDates ||
            Boolean(overtimeDateSet?.has(day.date) || mutualDateSet?.has(day.date) || loanDateSet?.has(day.date)));
        const isLockedCell = completedSetDates.has(day.date);
        const showLockedCell = isBorrowedCellVisible && isLockedCell;
        const projectedAssignment =
          projectedAssignmentIndex[createAssignmentKey(schedule.id, employee.sourceEmployeeId, day.date)] ?? null;
        const isProjectedCell = Boolean(projectedAssignment);
        const shiftKind = isBorrowedCellVisible ? shiftForDate(schedule, day.date) : "OFF";
        const selection = isBorrowedCellVisible
          ? getSelectionForCell(
              schedule.id,
              employee.sourceEmployeeId,
              day.date,
              shiftKind,
              assignments,
              timeCodes,
            )
          : {
              competencyId: null,
              timeCodeId: null,
              notes: null,
            };
        const isTemporaryLoanCell = isTemporaryLoanManagedSelection(selection);
        const isAwayOvertimeCell = projectedAssignment?.sourceType === "away-overtime";
        const overtimeClaimCompetencyId =
          !selection.competencyId && !selection.timeCodeId
            ? employee.overtimeCompetencyByDate?.[day.date] ?? null
            : null;
        // An away cell carries its code in the projected fields so the stored
        // ones stay empty for coverage and autofill. Displaying it is the only
        // thing that reads them back.
        const effectiveSelection = isAwayOvertimeCell
          ? {
              competencyId: projectedAssignment?.projectedCompetencyId ?? null,
              timeCodeId: projectedAssignment?.projectedTimeCodeId ?? null,
              notes: null,
            }
          : overtimeClaimCompetencyId
            ? {
                competencyId: overtimeClaimCompetencyId,
                timeCodeId: null,
                notes: selection.notes,
              }
            : selection;
        const activeCompetency = effectiveSelection.competencyId ? competencyMap[effectiveSelection.competencyId] : null;
        const activeTimeCode = effectiveSelection.timeCodeId ? timeCodeMap[effectiveSelection.timeCodeId] : null;
        const activeColorToken = activeTimeCode?.colorToken ?? activeCompetency?.colorToken ?? "";
        const hasCellNote = Boolean(selection.notes?.trim());
        const isSelected =
          selectedCell?.employeeId === employee.sourceEmployeeId && selectedCell.date === day.date;
        const isInDragRange =
          !isLockedCell &&
          dragRange?.employeeId === employee.sourceEmployeeId &&
          dayIndex >= Math.min(dragRange.startIndex, dragRange.currentIndex) &&
          dayIndex <= Math.max(dragRange.startIndex, dragRange.currentIndex);
        const isCoverageFocus =
          Boolean(selectedCoverageCompetencyId) &&
          setDates.has(day.date) &&
          highlightedMissingDates.has(day.date) &&
          activeCompetency?.id === selectedCoverageCompetencyId;
        const cellTitle = isAwayOvertimeCell
          ? `Overtime on ${projectedAssignment?.awayScheduleName ?? "another schedule"}`
          : isProjectedCell
          ? `${projectedAssignment?.subScheduleName ?? "Sub-schedule"} manages this cell`
          : getScheduleCellComment({
              notes: selection.notes,
              employeeName: employee.name,
              employeeId: employee.sourceEmployeeId,
              scheduleId: schedule.id,
              employeeMap,
              scheduleNameMap,
            });

        return (
          <div
            key={`${employee.rowId}-${day.date}`}
            data-date={day.date}
            className={`shift-cell shift-cell--${getShiftTone(shiftKind)} ${
              day.isWeekend ? "shift-cell--weekend" : ""
            } ${activeColorToken ? `legend-pill--${activeColorToken.toLowerCase()}` : ""} ${
              activeColorToken ? "shift-cell--coded" : ""
            } ${showLockedCell ? "shift-cell--locked" : ""} ${
              showLockedCell && activeColorToken ? "shift-cell--locked-coded" : ""
            } ${isSelected ? "shift-cell--selected" : ""} ${
              isInDragRange ? "shift-cell--range" : ""
            } ${highlightedMissingDates.has(day.date) && setDates.has(day.date) ? "shift-cell--missing-column" : ""} ${
              isCoverageFocus ? "shift-cell--coverage-focus" : ""
            } ${hasCellNote ? "shift-cell--has-note" : ""} ${isProjectedCell ? "shift-cell--projected" : ""} ${
              isAwayOvertimeCell ? "shift-cell--away" : ""
            } ${isOutsideMonth ? "shift-cell--outside" : ""}`}
            onPointerDown={(event) => {
              if (
                event.button !== 0 ||
                !canEdit ||
                !isBorrowedCellVisible ||
                isLockedCell ||
                isProjectedCell ||
                isTemporaryLoanCell
              ) {
                return;
              }

              onCellPointerDown(employee.sourceEmployeeId, day.date, dayIndex, effectiveSelection);
            }}
            onPointerEnter={(event) => {
              if (
                canEdit &&
                isBorrowedCellVisible &&
                !isLockedCell &&
                !isTemporaryLoanCell &&
                dragRange &&
                event.buttons === 1
              ) {
                onDragHover(employee.sourceEmployeeId, dayIndex);
              }
            }}
          >
            <button
              type="button"
              className={`shift-cell-button ${
                activeColorToken ? `legend-pill--${activeColorToken.toLowerCase()}` : ""
              }`}
              onClick={() => {
                // Locked (completed-set) cells still open the editor so a note
                // can be added; the editor greys out everything but the note.
                if (!canEdit || !isBorrowedCellVisible) {
                  return;
                }

                onCellClick({ employeeId: employee.sourceEmployeeId, date: day.date });
              }}
              disabled={!canEdit || !isBorrowedCellVisible}
              aria-label={
                isAwayOvertimeCell
                  ? `${employee.name} ${day.date} ${cellTitle}`
                  : `${employee.name} ${day.date} assignment`
              }
              title={cellTitle}
            >
              {viewMode === "week" ? (
                /* The wider week column has room for a second line. It carries
                   the code's own label, or the rotation's shift kind when the
                   cell is empty — both real values. Clock times and durations
                   are deliberately absent: no time code or schedule record in
                   this data model has them. */
                <span className="shift-cell__stack">
                  <span className="shift-cell__code">
                    {isBorrowedCellVisible ? getSelectionCode(effectiveSelection, competencyMap, timeCodeMap) : ""}
                  </span>
                  {isBorrowedCellVisible ? (
                    <span className="shift-cell__detail">
                      {isAwayOvertimeCell
                        ? `OT · ${projectedAssignment?.awayScheduleName ?? "Away"}`
                        : activeTimeCode?.label ?? activeCompetency?.label ?? shiftKind}
                    </span>
                  ) : null}
                </span>
              ) : (
                isBorrowedCellVisible ? getSelectionCode(effectiveSelection, competencyMap, timeCodeMap) : ""
              )}
              {hasCellNote ? <span className="shift-cell__note-indicator" aria-hidden="true" /> : null}
            </button>
          </div>
        );
      })}
    </div>
  );
});
