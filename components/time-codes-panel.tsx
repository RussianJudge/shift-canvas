"use client";

import { WorkspaceMilestone } from "@/components/workspace-performance";
import { teamPreviewCache } from "@/components/team-preview-cache";

import { useEffect, useMemo, useState, useTransition } from "react";

import { saveTimeCodes } from "@/app/actions";
import { AddDraftModal, CodeFields, COLOR_TOKENS } from "@/components/add-draft-modal";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/field";
import { Modal } from "@/components/ui/modal";
import type {
  SaveTimeCodesInput,
  SchedulerSnapshot,
  TimeCodeUpdate,
  TimeCodeUsageMode,
  TimeCodeWorkStatus,
} from "@/lib/types";

type EditableTimeCode = {
  id: string;
  code: string;
  label: string;
  colorToken: string;
  usageMode: TimeCodeUsageMode;
  workStatus: TimeCodeWorkStatus;
};

function RemoveTimeCodeModal({
  timeCode,
  onCancel,
  onConfirm,
}: {
  timeCode: EditableTimeCode;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      open
      onClose={onCancel}
      eyebrow="Time Codes"
      title="Remove time code?"
      description={`Remove ${timeCode.code || "this time code"}? This change will not save until you click Save.`}
      size="sm"
      footer={
        <>
          <Button variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={onConfirm}>
            Remove time code
          </Button>
        </>
      }
    />
  );
}

/** Clones editable rows so revert/save baselines are never mutated in place. */
function PlusIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function cloneTimeCodes(timeCodes: EditableTimeCode[]) {
  return timeCodes.map((timeCode) => ({ ...timeCode }));
}

/** Converts local UI row state into the payload expected by persistence. */
function normalizeTimeCode(timeCode: EditableTimeCode): TimeCodeUpdate {
  return {
    timeCodeId: timeCode.id,
    code: timeCode.code.trim(),
    label: timeCode.label.trim(),
    colorToken: timeCode.colorToken,
    usageMode: timeCode.usageMode,
    workStatus: timeCode.workStatus,
  };
}

/** Returns field-level validation issues that block a time code from saving. */
function getTimeCodeIssues(timeCode: EditableTimeCode) {
  const issues: string[] = [];

  if (!timeCode.code.trim()) {
    issues.push("Code required");
  }

  if (timeCode.code.trim().length > 5) {
    issues.push("Max 5 characters");
  }

  if (!timeCode.label.trim()) {
    issues.push("Label required");
  }

  return issues;
}

/** CRUD editor for the time codes that can be assigned on the scheduler. */
export function TimeCodesPanel({
  snapshot,
}: {
  snapshot: SchedulerSnapshot;
}) {
  const initialTimeCodes = useMemo<EditableTimeCode[]>(
    () =>
      snapshot.timeCodes.map((timeCode) => ({
        id: timeCode.id,
        code: timeCode.code,
        label: timeCode.label,
        colorToken: timeCode.colorToken,
        usageMode: timeCode.usageMode,
        workStatus: timeCode.workStatus,
      })),
    [snapshot.timeCodes],
  );

  const [timeCodes, setTimeCodes] = useState(initialTimeCodes);
  const [baselineTimeCodes, setBaselineTimeCodes] = useState(initialTimeCodes);
  const [deletedTimeCodeIds, setDeletedTimeCodeIds] = useState<string[]>([]);
  const [isAdding, setIsAdding] = useState(false);
  const [pendingRemoveTimeCodeId, setPendingRemoveTimeCodeId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [isSaving, startSaveTransition] = useTransition();

  useEffect(() => {
    setTimeCodes(cloneTimeCodes(initialTimeCodes));
    setBaselineTimeCodes(cloneTimeCodes(initialTimeCodes));
    setDeletedTimeCodeIds([]);
    setPendingRemoveTimeCodeId(null);
    setStatusMessage("");
  }, [initialTimeCodes]);

  const baselineMap = useMemo(
    () => new Map(baselineTimeCodes.map((timeCode) => [timeCode.id, normalizeTimeCode(timeCode)])),
    [baselineTimeCodes],
  );
  const dirtyTimeCodeIds = useMemo(
    () =>
      new Set(
        timeCodes
          .map((timeCode) => normalizeTimeCode(timeCode))
          .filter(
            (timeCode) => JSON.stringify(baselineMap.get(timeCode.timeCodeId)) !== JSON.stringify(timeCode),
          )
          .map((timeCode) => timeCode.timeCodeId),
      ),
    [baselineMap, timeCodes],
  );
  const invalidTimeCodeIds = useMemo(
    () =>
      new Set(timeCodes.filter((timeCode) => getTimeCodeIssues(timeCode).length > 0).map((timeCode) => timeCode.id)),
    [timeCodes],
  );

  const dirtyUpdates = timeCodes
    .map((timeCode) => normalizeTimeCode(timeCode))
    .filter(
      (timeCode) => JSON.stringify(baselineMap.get(timeCode.timeCodeId)) !== JSON.stringify(timeCode),
    );
  const hasChanges = dirtyUpdates.length > 0 || deletedTimeCodeIds.length > 0;
  const hasValidationErrors = invalidTimeCodeIds.size > 0;
  const pendingRemoveTimeCode = pendingRemoveTimeCodeId
    ? timeCodes.find((timeCode) => timeCode.id === pendingRemoveTimeCodeId) ?? null
    : null;
  const workingTimeCodes = timeCodes.filter((timeCode) => timeCode.workStatus === "working");
  const offTimeCodes = timeCodes.filter((timeCode) => timeCode.workStatus === "off");

  function updateTimeCode(
    timeCodeId: string,
    updater: (timeCode: EditableTimeCode) => EditableTimeCode,
  ) {
    setTimeCodes((current) =>
      current.map((timeCode) => (timeCode.id === timeCodeId ? updater(timeCode) : timeCode)),
    );
  }

  function handleAddTimeCode(data: FormData) {
    const nextTimeCode: EditableTimeCode = {
      id: `time-${crypto.randomUUID().slice(0, 8)}`,
      code: String(data.get("code") ?? "").trim().toUpperCase(),
      label: String(data.get("label") ?? "").trim(),
      colorToken: String(data.get("colorToken")),
      usageMode: data.get("usageMode") as TimeCodeUsageMode,
      workStatus: data.get("workStatus") as TimeCodeWorkStatus,
    };
    const issues = getTimeCodeIssues(nextTimeCode);
    if (issues.length) return issues;

    setTimeCodes((current) => [nextTimeCode, ...current]);
    setStatusMessage(`${nextTimeCode.code} added. Select Save to keep your changes.`);
    return [];
  }

  function handleRemoveTimeCode(timeCodeId: string) {
    setPendingRemoveTimeCodeId(timeCodeId);
  }

  function handleConfirmRemoveTimeCode() {
    if (!pendingRemoveTimeCode) {
      setPendingRemoveTimeCodeId(null);
      return;
    }

    const timeCodeId = pendingRemoveTimeCode.id;

    setTimeCodes((current) => current.filter((timeCode) => timeCode.id !== timeCodeId));

    if (baselineMap.has(timeCodeId)) {
      setDeletedTimeCodeIds((current) => [...current, timeCodeId]);
    }

    setPendingRemoveTimeCodeId(null);
    setStatusMessage("");
  }

  function handleSave() {
    if (hasValidationErrors) {
      setStatusMessage("Fix the highlighted time codes before saving.");
      return;
    }

    startSaveTransition(async () => {
      const result = await saveTimeCodes({
        updates: dirtyUpdates,
        deletedTimeCodeIds,
      } as SaveTimeCodesInput);
      setStatusMessage(result.message);

      if (result.ok) {
        teamPreviewCache.clear();
        setBaselineTimeCodes(cloneTimeCodes(timeCodes));
        setDeletedTimeCodeIds([]);
      }
    });
  }

  function handleRevert() {
    setTimeCodes(cloneTimeCodes(baselineTimeCodes));
    setDeletedTimeCodeIds([]);
    setStatusMessage("Changes reverted.");
  }

  function renderTimeCodeRows(groupedTimeCodes: EditableTimeCode[], emptyMessage: string) {
    if (groupedTimeCodes.length === 0) {
      return (
        <tr>
          <td colSpan={7}>
            <div className="empty-state">
              <strong>{emptyMessage}</strong>
              <span>Add or rename a code to place it in this group.</span>
            </div>
          </td>
        </tr>
      );
    }

    return groupedTimeCodes.map((timeCode) => (
      <tr
        key={timeCode.id}
        className={`${dirtyTimeCodeIds.has(timeCode.id) ? "table-row--dirty" : ""} ${
          invalidTimeCodeIds.has(timeCode.id) ? "table-row--invalid" : ""
        }`}
      >
        <td>
          <input
            className="table-input"
            value={timeCode.code}
            maxLength={5}
            onChange={(event) =>
              updateTimeCode(timeCode.id, (current) => ({
                ...current,
                code: event.target.value.toUpperCase(),
              }))
            }
          />
        </td>
        <td>
          <input
            className="table-input"
            value={timeCode.label}
            onChange={(event) =>
              updateTimeCode(timeCode.id, (current) => ({
                ...current,
                label: event.target.value,
              }))
            }
          />
        </td>
        <td>
          <select
            className="table-select"
            value={timeCode.colorToken}
            onChange={(event) =>
              updateTimeCode(timeCode.id, (current) => ({
                ...current,
                colorToken: event.target.value,
              }))
            }
          >
            {COLOR_TOKENS.map((token) => (
              <option key={token} value={token}>
                {token}
              </option>
            ))}
          </select>
        </td>
        <td>
          <select
            className="table-select"
            value={timeCode.usageMode}
            onChange={(event) =>
              updateTimeCode(timeCode.id, (current) => ({
                ...current,
                usageMode: event.target.value as TimeCodeUsageMode,
              }))
            }
          >
            <option value="manual">Manual</option>
            <option value="projected_only">Projected only</option>
            <option value="both">Both</option>
          </select>
        </td>
        <td>
          <select
            className="table-select"
            value={timeCode.workStatus}
            onChange={(event) =>
              updateTimeCode(timeCode.id, (current) => ({
                ...current,
                workStatus: event.target.value as TimeCodeWorkStatus,
              }))
            }
          >
            <option value="working">Working</option>
            <option value="off">Off</option>
          </select>
        </td>
        <td>
          <span className={`legend-pill legend-pill--${timeCode.colorToken.toLowerCase()}`}>
            {timeCode.code}
          </span>
        </td>
        <td>
          <div className="table-actions-cell">
            {invalidTimeCodeIds.has(timeCode.id) ? (
              <p className="row-issue">{getTimeCodeIssues(timeCode).join(" · ")}</p>
            ) : null}
            <Button
              variant="subtle"
              size="sm"
              className="time-codes-remove"
              onClick={() => handleRemoveTimeCode(timeCode.id)}
            >
              Remove
            </Button>
          </div>
        </td>
      </tr>
    ));
  }

  function renderTimeCodeTable(title: string, description: string, groupedTimeCodes: EditableTimeCode[], emptyMessage: string) {
    return (
      <section className="time-codes-section">
        <div className="time-codes-section__header">
          <h2 className="time-codes-section__title">{title}</h2>
          <span className="time-codes-section__count">{groupedTimeCodes.length}</span>
          {description ? <p className="time-codes-section__description">{description}</p> : null}
        </div>

        <div className="personnel-table-wrap time-codes-table-wrap">
          <table className="personnel-table time-codes-table">
            <thead>
              <tr>
                <th className="time-code-col-code">Code</th>
                <th className="time-code-col-label">Label</th>
                <th className="time-code-col-select">Color</th>
                <th className="time-code-col-select">Usage</th>
                <th className="time-code-col-select">Counts as</th>
                <th className="time-code-col-preview">Preview</th>
                <th className="time-code-col-actions">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>{renderTimeCodeRows(groupedTimeCodes, emptyMessage)}</tbody>
          </table>
        </div>
      </section>
    );
  }

  return (
    <section className="panel-frame">
      <WorkspaceMilestone count={snapshot.timeCodes.length} />
      <div className="panel-heading panel-heading--simple">
        <h1 className="panel-title">Time Codes</h1>
      </div>

      <div className="time-codes-toolbar">
        <div className="time-codes-toolbar__actions">
          <Button variant="secondary" onClick={() => setIsAdding(true)} disabled={isSaving}>
            <PlusIcon />
            Add time code
          </Button>
          <Button
            variant="secondary"
            onClick={handleRevert}
            disabled={isSaving || !hasChanges}
          >
            Revert
          </Button>
          <Button
            variant="primary"
            onClick={handleSave}
            loading={isSaving}
            disabled={!hasChanges || hasValidationErrors}
          >
            {isSaving ? "Saving..." : "Save"}
          </Button>
        </div>
      </div>

      <p className="time-codes-status" role="status" aria-live="polite">
        {hasValidationErrors
          ? "Fix the highlighted time codes before saving."
          : statusMessage}
      </p>

      <div className="time-codes-sections">
        {renderTimeCodeTable(
          "Working Time Codes",
          "",
          workingTimeCodes,
          "No working time codes yet.",
        )}
        {renderTimeCodeTable(
          "Off Time Codes",
          "",
          offTimeCodes,
          "No off time codes yet.",
        )}
      </div>

      {isAdding ? (
        <AddDraftModal title="Add time code" onClose={() => setIsAdding(false)} onAdd={handleAddTimeCode}>
          <CodeFields />
          <Select label="Usage" name="usageMode" defaultValue="manual">
            <option value="manual">Manual</option>
            <option value="projected_only">Projected only</option>
            <option value="both">Both</option>
          </Select>
          <Select label="Counts as" name="workStatus" defaultValue="working">
            <option value="working">Working</option>
            <option value="off">Off</option>
          </Select>
        </AddDraftModal>
      ) : null}
      {pendingRemoveTimeCode ? (
        <RemoveTimeCodeModal
          timeCode={pendingRemoveTimeCode}
          onCancel={() => setPendingRemoveTimeCodeId(null)}
          onConfirm={handleConfirmRemoveTimeCode}
        />
      ) : null}
    </section>
  );
}
