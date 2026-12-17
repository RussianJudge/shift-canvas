"use client";

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { getEmployeeMap, shiftForDate } from "@/lib/scheduling";
import type { Competency, GridSchedule as Schedule } from "@/lib/types";

export default function TemporaryLoanModal({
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
