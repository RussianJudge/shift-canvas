"use client";

import { WorkspaceMilestone } from "@/components/workspace-performance";
import { teamPreviewCache } from "@/components/team-preview-cache";

import { useEffect, useMemo, useState, useTransition } from "react";

import { AddDraftModal, CodeFields, COLOR_TOKENS } from "@/components/add-draft-modal";
import { Button } from "@/components/ui/button";
import { Select, TextInput } from "@/components/ui/field";
import { Modal } from "@/components/ui/modal";
import {
  saveCompetencies,
  saveScheduleCompetencies,
  saveSubScheduleCompetencies,
} from "@/app/actions";
import type {
  CompetencyUpdate,
  SaveCompetenciesInput,
  SaveScheduleCompetenciesInput,
  SaveSubScheduleCompetenciesInput,
  SchedulerSnapshot,
} from "@/lib/types";

type EditableCompetency = {
  id: string;
  code: string;
  label: string;
  colorToken: string;
  requiredStaff: number;
  qualifiedEmployeeCount: number;
};

type ScheduleTargetKey = "main" | `sub:${string}`;

function RemoveCompetencyModal({
  competency,
  onCancel,
  onConfirm,
}: {
  competency: EditableCompetency;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      open
      onClose={onCancel}
      eyebrow="Competencies"
      title="Remove competency?"
      description={`Remove ${competency.code || "this competency"}? This change will not save until you click Save.`}
      size="sm"
      footer={
        <>
          <Button variant="secondary" onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={onConfirm}>
            Remove competency
          </Button>
        </>
      }
    />
  );
}

function cloneCompetencies(competencies: EditableCompetency[]) {
  return competencies.map((competency) => ({ ...competency }));
}

function normalizeCompetency(competency: EditableCompetency): CompetencyUpdate {
  return {
    competencyId: competency.id,
    code: competency.code.trim(),
    label: competency.label.trim(),
    colorToken: competency.colorToken,
    requiredStaff: competency.requiredStaff,
  };
}

function getCompetencyIssues(competency: EditableCompetency) {
  const issues: string[] = [];
  const trimmedCode = competency.code.trim();

  if (!trimmedCode) {
    issues.push("Code required");
  }

  if (trimmedCode.length > 5) {
    issues.push("Max 5 characters");
  }

  if (!competency.label.trim()) {
    issues.push("Label required");
  }

  if (!Number.isInteger(competency.requiredStaff) || competency.requiredStaff < 1) {
    issues.push("Min 1 staff required");
  }

  return issues;
}

function buildInitialTargetKey(snapshot: SchedulerSnapshot): ScheduleTargetKey | "" {
  if (snapshot.schedules.length > 0) {
    return "main";
  }

  if (snapshot.subSchedules[0]?.id) {
    return `sub:${snapshot.subSchedules[0].id}`;
  }

  return "";
}

export function CompetenciesPanel({
  snapshot,
}: {
  snapshot: SchedulerSnapshot;
}) {
  const [viewMode, setViewMode] = useState<"library" | "availability">("library");
  const initialCompetencies = useMemo<EditableCompetency[]>(
    () =>
      snapshot.competencies.map((competency) => ({
        id: competency.id,
        code: competency.code,
        label: competency.label,
        colorToken: competency.colorToken,
        requiredStaff: competency.requiredStaff,
        qualifiedEmployeeCount: snapshot.schedules
          .flatMap((schedule) => schedule.employees)
          .filter((employee) => employee.competencyIds.includes(competency.id)).length,
      })),
    [snapshot.competencies, snapshot.schedules],
  );

  const [competencies, setCompetencies] = useState(initialCompetencies);
  const [baselineCompetencies, setBaselineCompetencies] = useState(initialCompetencies);
  const [deletedCompetencyIds, setDeletedCompetencyIds] = useState<string[]>([]);
  const [isAdding, setIsAdding] = useState(false);
  const [pendingRemoveCompetencyId, setPendingRemoveCompetencyId] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState("");
  const [isSaving, startSaveTransition] = useTransition();
  const [isSavingScheduleCompetencies, startScheduleSaveTransition] = useTransition();
  const [isSavingSubScheduleCompetencies, startSubScheduleSaveTransition] = useTransition();
  const [selectedTargetKey, setSelectedTargetKey] = useState<ScheduleTargetKey | "">(buildInitialTargetKey(snapshot));

  useEffect(() => {
    setCompetencies(cloneCompetencies(initialCompetencies));
    setBaselineCompetencies(cloneCompetencies(initialCompetencies));
    setDeletedCompetencyIds([]);
    setPendingRemoveCompetencyId(null);
    setStatusMessage("");
  }, [initialCompetencies]);

  useEffect(() => {
    setSelectedTargetKey((current) => {
      if (
        current &&
        ((current === "main" && snapshot.schedules.length > 0) ||
          snapshot.subSchedules.some((subSchedule) => `sub:${subSchedule.id}` === current))
      ) {
        return current;
      }

      return buildInitialTargetKey(snapshot);
    });
  }, [snapshot.schedules, snapshot.subSchedules]);

  const selectedSubScheduleId = selectedTargetKey.startsWith("sub:") ? selectedTargetKey.slice("sub:".length) : "";
  const selectedSubSchedule = snapshot.subSchedules.find((subSchedule) => subSchedule.id === selectedSubScheduleId) ?? null;
  const selectedTargetLabel = selectedTargetKey === "main"
    ? "Main schedule"
    : selectedSubSchedule?.name ?? null;
  const selectedTargetIsArchived = selectedSubSchedule?.isArchived ?? false;
  const selectedTargetCompetencyIds = useMemo(
    () =>
      selectedTargetKey === "main"
        ? Array.from(new Set(snapshot.schedules.flatMap((schedule) => schedule.competencyIds))).sort()
        : [...(selectedSubSchedule?.competencyIds ?? [])].sort(),
    [selectedSubSchedule?.competencyIds, selectedTargetKey, snapshot.schedules],
  );
  const selectedTargetCompetencySignature = useMemo(
    () => JSON.stringify(selectedTargetCompetencyIds),
    [selectedTargetCompetencyIds],
  );
  const [baselineTargetCompetencyIds, setBaselineTargetCompetencyIds] = useState<string[]>(
    selectedTargetCompetencyIds,
  );
  const [draftTargetCompetencyIds, setDraftTargetCompetencyIds] = useState<string[]>(
    selectedTargetCompetencyIds,
  );

  useEffect(() => {
    setBaselineTargetCompetencyIds(selectedTargetCompetencyIds);
    setDraftTargetCompetencyIds(selectedTargetCompetencyIds);
    setStatusMessage("");
  }, [selectedTargetCompetencySignature, selectedTargetKey]);

  const baselineMap = useMemo(
    () => new Map(baselineCompetencies.map((competency) => [competency.id, normalizeCompetency(competency)])),
    [baselineCompetencies],
  );
  const dirtyCompetencyIds = useMemo(
    () =>
      new Set(
        competencies
          .map((competency) => normalizeCompetency(competency))
          .filter(
            (competency) =>
              JSON.stringify(baselineMap.get(competency.competencyId)) !== JSON.stringify(competency),
          )
          .map((competency) => competency.competencyId),
      ),
    [baselineMap, competencies],
  );
  const invalidCompetencyIds = useMemo(
    () =>
      new Set(
        competencies.filter((competency) => getCompetencyIssues(competency).length > 0).map((competency) => competency.id),
      ),
    [competencies],
  );

  const dirtyUpdates = competencies
    .map((competency) => normalizeCompetency(competency))
    .filter(
      (competency) =>
        JSON.stringify(baselineMap.get(competency.competencyId)) !== JSON.stringify(competency),
    );
  const hasLibraryChanges = dirtyUpdates.length > 0 || deletedCompetencyIds.length > 0;
  const hasValidationErrors = invalidCompetencyIds.size > 0;
  const hasAvailabilityChanges =
    JSON.stringify([...baselineTargetCompetencyIds].sort()) !==
    JSON.stringify([...draftTargetCompetencyIds].sort());
  const pendingRemoveCompetency = pendingRemoveCompetencyId
    ? competencies.find((competency) => competency.id === pendingRemoveCompetencyId) ?? null
    : null;

  function updateCompetency(
    competencyId: string,
    updater: (competency: EditableCompetency) => EditableCompetency,
  ) {
    setCompetencies((current) =>
      current.map((competency) => (competency.id === competencyId ? updater(competency) : competency)),
    );
  }

  function handleAddCompetency(data: FormData) {
    const nextCompetency: EditableCompetency = {
      id: `comp-${crypto.randomUUID().slice(0, 8)}`,
      code: String(data.get("code") ?? "").trim(),
      label: String(data.get("label") ?? "").trim(),
      colorToken: String(data.get("colorToken")),
      requiredStaff: Number(data.get("requiredStaff")),
      qualifiedEmployeeCount: 0,
    };
    const issues = getCompetencyIssues(nextCompetency);
    if (issues.length) return issues;

    setCompetencies((current) => [nextCompetency, ...current]);
    setStatusMessage(`${nextCompetency.code} added. Select Save to keep your changes.`);
    return [];
  }

  function handleRemoveCompetency(competencyId: string) {
    setPendingRemoveCompetencyId(competencyId);
  }

  function handleConfirmRemoveCompetency() {
    if (!pendingRemoveCompetency) {
      setPendingRemoveCompetencyId(null);
      return;
    }

    const competencyId = pendingRemoveCompetency.id;

    setCompetencies((current) => current.filter((competency) => competency.id !== competencyId));

    if (baselineMap.has(competencyId)) {
      setDeletedCompetencyIds((current) => [...current, competencyId]);
    }

    setPendingRemoveCompetencyId(null);
    setStatusMessage("");
  }

  function handleSaveLibrary() {
    if (hasValidationErrors) {
      setStatusMessage("Fix the highlighted competencies before saving.");
      return;
    }

    startSaveTransition(async () => {
      const result = await saveCompetencies({
        updates: dirtyUpdates,
        deletedCompetencyIds,
      } as SaveCompetenciesInput);
      setStatusMessage(result.message);

      if (result.ok) {
        teamPreviewCache.clear();
        setBaselineCompetencies(cloneCompetencies(competencies));
        setDeletedCompetencyIds([]);
      }
    });
  }

  function handleRevertLibrary() {
    setCompetencies(cloneCompetencies(baselineCompetencies));
    setDeletedCompetencyIds([]);
    setStatusMessage("Changes reverted.");
  }

  function toggleTargetCompetency(competencyId: string) {
    setDraftTargetCompetencyIds((current) =>
      current.includes(competencyId)
        ? current.filter((id) => id !== competencyId)
        : [...current, competencyId],
    );
    setStatusMessage("");
  }

  function handleSaveAvailability() {
    if (selectedTargetKey !== "main" && !selectedSubSchedule) {
      setStatusMessage("Select a schedule first.");
      return;
    }

    if (selectedTargetKey === "main") {
      startScheduleSaveTransition(async () => {
        for (const schedule of snapshot.schedules) {
          const result = await saveScheduleCompetencies({
            scheduleId: schedule.id,
            competencyIds: draftTargetCompetencyIds,
          } as SaveScheduleCompetenciesInput);

          if (!result.ok) {
            setStatusMessage(result.message);
            return;
          }
          teamPreviewCache.clear();
        }

        setStatusMessage("Main schedule competencies saved.");
        if (snapshot.schedules.length > 0) {
          setBaselineTargetCompetencyIds([...draftTargetCompetencyIds]);
        }
      });
      return;
    }

    startSubScheduleSaveTransition(async () => {
      const result = await saveSubScheduleCompetencies({
        subScheduleId: selectedSubSchedule!.id,
        competencyIds: draftTargetCompetencyIds,
      } as SaveSubScheduleCompetenciesInput);
      setStatusMessage(result.message);

      if (result.ok) {
        teamPreviewCache.clear();
        setBaselineTargetCompetencyIds([...draftTargetCompetencyIds]);
      }
    });
  }

  function handleRevertAvailability() {
    setDraftTargetCompetencyIds([...baselineTargetCompetencyIds]);
    setStatusMessage("Changes reverted.");
  }

  return (
    <section className="panel-frame">
      <WorkspaceMilestone count={snapshot.competencies.length} />
      <div className="panel-heading panel-heading--simple">
        <h1 className="panel-title">Competencies</h1>
      </div>

      <div className="competencies-toolbar">
        {/* Two real views, so this is a genuine view switch. Built from Button
            with aria-pressed rather than a new shared SegmentedControl, which
            the audit schedules for Phase 4 alongside the Week view. */}
        <div className="competencies-viewswitch" role="group" aria-label="Competencies view">
          <Button
            variant={viewMode === "library" ? "primary" : "secondary"}
            aria-pressed={viewMode === "library"}
            onClick={() => setViewMode("library")}
          >
            Competency library
          </Button>
          <Button
            variant={viewMode === "availability" ? "primary" : "secondary"}
            aria-pressed={viewMode === "availability"}
            onClick={() => setViewMode("availability")}
          >
            Schedule availability
          </Button>
        </div>

        <div className="competencies-toolbar__actions">
          {viewMode === "library" ? (
            <>
              <Button variant="secondary" onClick={() => setIsAdding(true)} disabled={isSaving}>
                Add competency
              </Button>
              <Button
                variant="secondary"
                onClick={handleRevertLibrary}
                disabled={isSaving || !hasLibraryChanges}
              >
                Revert
              </Button>
              <Button
                variant="primary"
                onClick={handleSaveLibrary}
                loading={isSaving}
                disabled={!hasLibraryChanges || hasValidationErrors}
              >
                {isSaving ? "Saving..." : "Save"}
              </Button>
            </>
          ) : (
            <>
              <Select
                label="Schedule"
                fieldClassName="competencies-schedule-field"
                value={selectedTargetKey}
                onChange={(event) => {
                  setSelectedTargetKey(event.target.value as ScheduleTargetKey);
                  setStatusMessage("");
                }}
              >
                {snapshot.schedules.length > 0 ? <option value="main">Main schedule</option> : null}
                <optgroup label="Sub-schedules">
                  {snapshot.subSchedules.map((subSchedule) => (
                    <option key={`sub:${subSchedule.id}`} value={`sub:${subSchedule.id}`}>
                      {subSchedule.name}{subSchedule.isArchived ? " (Archived)" : ""}
                    </option>
                  ))}
                </optgroup>
              </Select>
              <Button
                variant="secondary"
                onClick={handleRevertAvailability}
                disabled={
                  isSavingScheduleCompetencies ||
                  isSavingSubScheduleCompetencies ||
                  !hasAvailabilityChanges
                }
              >
                Revert
              </Button>
              <Button
                variant="primary"
                onClick={handleSaveAvailability}
                loading={isSavingScheduleCompetencies || isSavingSubScheduleCompetencies}
                disabled={
                  !selectedTargetLabel ||
                  selectedTargetIsArchived ||
                  !hasAvailabilityChanges
                }
              >
                {isSavingScheduleCompetencies || isSavingSubScheduleCompetencies ? "Saving..." : "Save"}
              </Button>
            </>
          )}
        </div>
      </div>

      <p className="competencies-status" role="status" aria-live="polite">
        {viewMode === "library" && hasValidationErrors
          ? "Fix the highlighted competencies before saving."
          : statusMessage
          ? statusMessage
          : viewMode === "availability" && selectedTargetLabel
          ? selectedTargetIsArchived
            ? "Archived sub-schedules stay visible for history but their competency set is read-only."
            : selectedTargetKey === "main"
              ? "Choose which competencies the main schedule can use across its builder and overtime board."
              : `Choose which competencies ${selectedTargetLabel} can use in its builder and overtime board.`
          : ""}
      </p>

      {viewMode === "library" ? (
        <div className="personnel-table-wrap competencies-table-wrap">
          <table className="personnel-table competencies-table">
            <thead>
              <tr>
                <th className="competency-col-code">Code</th>
                <th className="competency-col-label">Label</th>
                <th className="competency-col-num">Staff required</th>
                <th className="competency-col-num">Qualified staff</th>
                <th className="competency-col-color">Color</th>
                <th className="competency-col-preview">Preview</th>
                <th className="competency-col-actions">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {competencies.map((competency) => (
                <tr
                  key={competency.id}
                  className={`${dirtyCompetencyIds.has(competency.id) ? "table-row--dirty" : ""} ${
                    invalidCompetencyIds.has(competency.id) ? "table-row--invalid" : ""
                  }`}
                >
                  <td>
                    <input
                      className="table-input"
                      maxLength={5}
                      value={competency.code}
                      onChange={(event) =>
                        updateCompetency(competency.id, (current) => ({
                          ...current,
                          code: event.target.value,
                        }))
                      }
                    />
                  </td>
                  <td>
                    <input
                      className="table-input"
                      value={competency.label}
                      onChange={(event) =>
                        updateCompetency(competency.id, (current) => ({
                          ...current,
                          label: event.target.value,
                        }))
                      }
                    />
                  </td>
                  <td>
                    <input
                      className="table-input"
                      type="number"
                      min="1"
                      value={competency.requiredStaff}
                      onChange={(event) =>
                        updateCompetency(competency.id, (current) => ({
                          ...current,
                          requiredStaff: Math.max(1, Number(event.target.value || 1)),
                        }))
                      }
                    />
                  </td>
                  <td>{competency.qualifiedEmployeeCount}</td>
                  <td>
                    <select
                      className="table-select"
                      value={competency.colorToken}
                      onChange={(event) =>
                        updateCompetency(competency.id, (current) => ({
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
                    <span className={`legend-pill legend-pill--${competency.colorToken.toLowerCase()}`}>
                      {competency.code}
                    </span>
                  </td>
                  <td>
                    <div className="table-actions-cell">
                      {invalidCompetencyIds.has(competency.id) ? (
                        <p className="row-issue">{getCompetencyIssues(competency).join(" · ")}</p>
                      ) : null}
                      <Button
                        variant="subtle"
                        size="sm"
                        className="competencies-remove"
                        onClick={() => handleRemoveCompetency(competency.id)}
                      >
                        Remove
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
              {competencies.length === 0 ? (
                <tr>
                  <td colSpan={7}>
                    <div className="empty-state">
                      <strong>No competencies yet.</strong>
                      <span>Add a competency to populate the schedule options.</span>
                    </div>
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="personnel-table-wrap competencies-table-wrap">
          <table className="personnel-table competencies-table">
            <thead>
              <tr>
                <th className="competency-col-enabled">Enabled</th>
                <th className="competency-col-code">Code</th>
                <th className="competency-col-label">Label</th>
                <th className="competency-col-num">Staff required</th>
                <th className="competency-col-num">Qualified staff</th>
                <th className="competency-col-preview">Preview</th>
              </tr>
            </thead>
            <tbody>
              {selectedTargetLabel ? (
                competencies.map((competency) => {
                  const isEnabled = draftTargetCompetencyIds.includes(competency.id);

                  return (
                    <tr key={`${selectedTargetKey}-${competency.id}`}>
                      <td>
                        <label className="subschedule-status-toggle">
                          <input
                            type="checkbox"
                            checked={isEnabled}
                            disabled={selectedTargetIsArchived}
                            onChange={() => toggleTargetCompetency(competency.id)}
                          />
                          <span>{isEnabled ? "Included" : "Hidden"}</span>
                        </label>
                      </td>
                      <td>{competency.code}</td>
                      <td>{competency.label}</td>
                      <td>{competency.requiredStaff}</td>
                      <td>{competency.qualifiedEmployeeCount}</td>
                      <td>
                        <span className={`legend-pill legend-pill--${competency.colorToken.toLowerCase()}`}>
                          {competency.code}
                        </span>
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={6}>
                    <div className="empty-state">
                      <strong>No schedules available.</strong>
                      <span>Create a main schedule or sub-schedule first, then assign its allowed competencies here.</span>
                    </div>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}

      {isAdding ? (
        <AddDraftModal title="Add competency" onClose={() => setIsAdding(false)} onAdd={handleAddCompetency}>
          <CodeFields />
          <TextInput label="Staff required" name="requiredStaff" type="number" min={1} defaultValue={1} required />
        </AddDraftModal>
      ) : null}
      {pendingRemoveCompetency ? (
        <RemoveCompetencyModal
          competency={pendingRemoveCompetency}
          onCancel={() => setPendingRemoveCompetencyId(null)}
          onConfirm={handleConfirmRemoveCompetency}
        />
      ) : null}
    </section>
  );
}
