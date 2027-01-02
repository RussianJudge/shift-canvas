"use client";

import { beginNavigation, WorkspaceMilestone } from "@/components/workspace-performance";
import { teamPreviewCache } from "@/components/team-preview-cache";

import { useEffect, useMemo, useState, useTransition } from "react";

import {
  acceptMutualApplication,
  approveMutualPosting,
  rejectMutualPosting,
  applyToMutualPosting,
  cancelAcceptedMutual,
  createMutualPosting,
  saveMutualSettings,
  withdrawMutualApplication,
  withdrawMutualPosting,
} from "@/app/actions";
import { AppDateSelector } from "@/components/app-date-selector";
import { deriveInitials } from "@/lib/initials";
import { Badge } from "@/components/ui/badge";
import { Button, IconButton } from "@/components/ui/button";
import { Select, TextInput } from "@/components/ui/field";
import { Modal } from "@/components/ui/modal";
import { getEmployeeMap } from "@/lib/scheduling";
import { formatMutualDate, getMutualDateWindow, getMutualShiftDates, isMutualExchangeComplete } from "@/lib/mutuals";
import { useBusinessToday } from "@/lib/use-business-today";
import type { AppSession, MutualSettings, MutualShiftPosting, MutualsSnapshot, Schedule, ShiftKind } from "@/lib/types";

function formatYearLabel(monthKey: string) {
  return monthKey.slice(0, 4);
}

const pickerDate = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

/** Turns a shift kind into the one-letter badge shown in mutual date pills. */
function getShiftBadgeLabel(shiftKind: ShiftKind) {
  return shiftKind === "DAY" ? "D" : shiftKind === "NIGHT" ? "N" : "O";
}

function formatCardShift(date: string, shiftKind: ShiftKind = "OFF") {
  return `${formatMutualDate(date)} · ${getShiftBadgeLabel(shiftKind)}`;
}

/** Human-friendly label used on mutual posting and application status pills. */
function getStatusLabel(status: MutualShiftPosting["status"]) {
  switch (status) {
    case "pending_leader_approval":
      return "Pending approval";
    case "accepted":
      return "Live";
    case "withdrawn":
      return "Withdrawn";
    case "cancelled":
      return "Cancelled";
    case "rejected":
      return "Rejected";
    default:
      return "Open";
  }
}

function getLeaderApprovalLabel({
  scheduleName,
  approvedAt,
  approvedByName,
}: {
  scheduleName: string;
  approvedAt: string | null;
  approvedByName: string | null;
}) {
  return approvedAt
    ? `Shift ${scheduleName} approved${approvedByName ? ` by ${approvedByName}` : ""}`
    : `Shift ${scheduleName} pending`;
}

function PlusIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

/** Swap glyph shown between the two sides of an exchange. */
function ExchangeIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 8h13l-3-3M20 16H7l3 3" />
    </svg>
  );
}

/** Initials avatar; omitted entirely when no letters can be derived. */
function MutualAvatar({ name }: { name: string }) {
  const initials = deriveInitials(name);

  if (!initials) {
    return null;
  }

  return (
    <span className="mutual-avatar" aria-hidden="true">
      {initials}
    </span>
  );
}

/**
 * Date chips tinted by the shift they belong to. The tint maps existing
 * shift-kind data onto the grid's own day/night hues — it does not introduce
 * a new status or redefine a code.
 */
function MutualDateChips({ dates, shiftKinds }: { dates: string[]; shiftKinds: ShiftKind[] }) {
  return (
    <div className="mutual-date-summary">
      {dates.map((date, index) => {
        const shiftKind = shiftKinds[index] ?? "OFF";

        return (
          <span key={date} className={`mutual-date-chip mutual-date-chip--${shiftKind.toLowerCase()}`}>
            {formatCardShift(date, shiftKind)}
          </span>
        );
      })}
    </div>
  );
}

/** One side of an exchange: who they are and which shifts they bring. */
function MutualExchangeSide({
  name,
  dates,
  shiftKinds,
}: {
  name: string;
  dates: string[];
  shiftKinds: ShiftKind[];
}) {
  return (
    <div className="mutual-exchange__side">
      <div className="mutual-party">
        <MutualAvatar name={name} />
        <strong className="mutual-party__name">{name}</strong>
      </div>
      <MutualDateChips dates={dates} shiftKinds={shiftKinds} />
    </div>
  );
}

/** Reusable date grid used for both posting and applying to mutual swaps. */
function SettingsIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 8.25a3.75 3.75 0 1 1 0 7.5a3.75 3.75 0 0 1 0-7.5Z" />
      <path d="M19.5 12a7.46 7.46 0 0 0-.15-1.5l2.1-1.62l-2-3.46l-2.48 1a7.6 7.6 0 0 0-2.6-1.5L14 2.25h-4l-.38 2.67a7.6 7.6 0 0 0-2.6 1.5l-2.48-1l-2 3.46l2.1 1.62a7.4 7.4 0 0 0 0 3l-2.1 1.62l2 3.46l2.48-1a7.6 7.6 0 0 0 2.6 1.5l.38 2.67h4l.38-2.67a7.6 7.6 0 0 0 2.6-1.5l2.48 1l2-3.46l-2.1-1.62c.1-.49.15-.99.15-1.5Z" />
    </svg>
  );
}

function MutualSettingsModal({
  settings,
  isSaving,
  onChange,
  onClose,
  onSave,
}: {
  settings: MutualSettings;
  isSaving: boolean;
  onChange: (updater: (settings: MutualSettings) => MutualSettings) => void;
  onClose: () => void;
  onSave: () => void;
}) {
  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Mutual settings"
      title="Rules for this business area"
      dismissible={!isSaving}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isSaving}>
            Cancel
          </Button>
          <Button variant="primary" onClick={onSave} loading={isSaving}>
            {isSaving ? "Saving..." : "Save settings"}
          </Button>
        </>
      }
    >
      <div className="mutual-modal-fields">
        <TextInput
          label="Max shifts per posting"
          type="number"
          min={1}
          placeholder="No limit"
          value={settings.maxShiftsPerPosting ?? ""}
          disabled={isSaving}
          onChange={(event) =>
            onChange((current) => ({
              ...current,
              maxShiftsPerPosting: event.target.value === "" ? null : Number(event.target.value),
            }))
          }
        />

        <TextInput
          label="Post up to this many months ahead"
          type="number"
          min={1}
          value={settings.postingHorizonMonths}
          disabled={isSaving}
          onChange={(event) =>
            onChange((current) => ({
              ...current,
              postingHorizonMonths: Number(event.target.value),
            }))
          }
        />

        <label className="subschedule-status-toggle">
          <input
            type="checkbox"
            checked={settings.requireLeaderApproval}
            disabled={isSaving}
            onChange={(event) =>
              onChange((current) => ({
                ...current,
                requireLeaderApproval: event.target.checked,
              }))
            }
          />
          <span>Require leader approval before a mutual takes effect</span>
        </label>
      </div>
    </Modal>
  );
}

function MutualPeriodFields({
  label,
  month,
  dateWindow,
  onChange,
}: {
  label: "Post" | "Offer";
  month: string;
  dateWindow: ReturnType<typeof getMutualDateWindow>;
  onChange: (month: string) => void;
}) {
  const year = formatYearLabel(month);
  const months = Array.from({ length: 12 }, (_, index) => `${year}-${String(index + 1).padStart(2, "0")}`)
    .filter(key => key <= dateWindow.limit.slice(0, 7));
  const monthName = new Intl.DateTimeFormat("en-US", { month: "long", timeZone: "UTC" });

  return (
    <>
      <Select
        label={`${label} year`}
        value={year}
        onChange={event => onChange(dateWindow.resolveMonth(event.target.value + month.slice(4)))}
      >
        {dateWindow.years.map(option => <option key={option} value={option}>{option}</option>)}
      </Select>
      <Select
        label={`${label} month`}
        value={month}
        hint={`Available through ${formatMutualDate(dateWindow.limit)}`}
        onChange={event => onChange(event.target.value)}
      >
        {months.map(key => (
          <option key={key} value={key}>{monthName.format(new Date(key + "-01T00:00:00Z"))}</option>
        ))}
      </Select>
    </>
  );
}

function MutualDatePicker({
  title,
  dates,
  selectedDates,
  onToggle,
  helper,
}: {
  title: string;
  dates: Array<{ date: string; shiftKind: ShiftKind }>;
  selectedDates: string[];
  onToggle: (date: string) => void;
  helper?: string;
}) {
  const otherDates = selectedDates.filter(date => !dates.some(entry => entry.date === date));
  return (
    <div className="mutual-picker">
      <div className="mutual-picker__header">
        <strong>{title}</strong>
        {helper ? <span>{helper}</span> : null}
      </div>
      <div className="mutual-picker__grid">
        {!dates.length && <span>No eligible shifts this month.</span>}
        {dates.map((entry) => {
          const isSelected = selectedDates.includes(entry.date);

          return (
            <button
              key={entry.date}
              type="button"
              aria-pressed={isSelected}
              className={`mutual-date-pill ${isSelected ? "mutual-date-pill--selected" : ""}`}
              onClick={() => onToggle(entry.date)}
            >
              <strong>{pickerDate.format(new Date(entry.date + "T00:00:00Z"))}</strong>
              <span>{getShiftBadgeLabel(entry.shiftKind)}</span>
            </button>
          );
        })}
      </div>
      {otherDates.length > 0 && (
        <>
          <strong>Also selected</strong>
          <div className="mutual-picker__grid">
            {otherDates.map(date => (
              <button
                type="button"
                key={date}
                className="mutual-date-pill mutual-date-pill--selected"
                aria-label={`Remove ${formatMutualDate(date)}`}
                onClick={() => onToggle(date)}
              >
                <strong>{formatMutualDate(date)}</strong>
                <span aria-hidden="true">&times;</span>
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/**
 * Modal used when a user offers their own shifts against an existing mutual.
 *
 * The picker shows every date the applicant is working, including ones the
 * poster also works, so day/night shifts can be swapped between them.
 */
function MutualApplyModal({
  viewer,
  snapshot,
  posting,
  selectedEmployeeId,
  selectedDates,
  onEmployeeChange,
  onToggleDate,
  onClose,
  onSubmit,
  isSubmitting,
}: {
  viewer: AppSession;
  snapshot: MutualsSnapshot;
  posting: MutualShiftPosting;
  selectedEmployeeId: string;
  selectedDates: string[];
  onEmployeeChange: (employeeId: string) => void;
  onToggleDate: (date: string) => void;
  onClose: () => void;
  onSubmit: () => void;
  isSubmitting: boolean;
}) {
  const employeeMap = getEmployeeMap(snapshot.schedules);
  const employee = employeeMap[selectedEmployeeId];
  const dateWindow = getMutualDateWindow(snapshot.settings.postingHorizonMonths);
  const [selectedMonth, setSelectedMonth] = useState(posting.dates[0]?.slice(0, 7) ?? posting.month);
  const offerMonth = dateWindow.resolveMonth(selectedMonth);
  const schedule = employee ? snapshot.schedules.find((entry) => entry.id === employee.scheduleId) ?? null : null;
  const availableDates = schedule ? getMutualShiftDates(schedule, offerMonth, dateWindow.limit) : [];

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Mutuals"
      title="Apply to mutual"
      description={`Match ${posting.ownerEmployeeName}'s ${posting.dates.length} posted shift${posting.dates.length === 1 ? "" : "s"} with your own dates.`}
      size="lg"
      dismissible={!isSubmitting}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isSubmitting}>
            Cancel
          </Button>
          <Button variant="primary" onClick={onSubmit} loading={isSubmitting}>
            {isSubmitting ? "Submitting..." : "Submit application"}
          </Button>
        </>
      }
    >
      <>
        <div className="mutual-modal-fields">
          {viewer.role === "worker" ? (
            <div className="mutual-static-field">
              <span className="mutual-static-field__label">Apply as</span>
              <strong className="mutual-static-field__value">{employee?.name ?? viewer.displayName}</strong>
            </div>
          ) : (
            <Select
              label="Apply as"
              value={selectedEmployeeId}
              onChange={(event) => onEmployeeChange(event.target.value)}
            >
              {snapshot.schedules
                .flatMap((schedule) => schedule.employees)
                .filter((entry) => entry.id !== posting.ownerEmployeeId && entry.scheduleId !== posting.ownerScheduleId)
                .sort((left, right) => left.name.localeCompare(right.name))
                .map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {entry.name}
                  </option>
                ))}
            </Select>
          )}

          <MutualPeriodFields label="Offer" month={offerMonth} dateWindow={dateWindow} onChange={setSelectedMonth} />
        </div>

        <MutualDatePicker
          title="Offered shifts"
          dates={availableDates}
          selectedDates={selectedDates}
          onToggle={onToggleDate}
          helper={`${selectedDates.length}/${posting.dates.length} selected`}
        />
      </>
    </Modal>
  );
}

function MutualPostModal({
  viewer,
  allEmployees,
  selectedPostingEmployee,
  selectedPostingEmployeeId,
  initialMonth,
  horizonMonths,
  schedule,
  postingDates,
  canPostForOthers,
  onEmployeeChange,
  onToggleDate,
  onClose,
  onSubmit,
  isSubmitting,
}: {
  viewer: AppSession;
  allEmployees: Array<{ id: string; name: string }>;
  selectedPostingEmployee: { name: string; scheduleId: string } | null;
  selectedPostingEmployeeId: string;
  initialMonth: string;
  horizonMonths: number;
  schedule: Schedule | null;
  postingDates: string[];
  canPostForOthers: boolean;
  onEmployeeChange: (employeeId: string) => void;
  onToggleDate: (date: string) => void;
  onClose: () => void;
  onSubmit: () => void;
  isSubmitting: boolean;
}) {
  const dateWindow = getMutualDateWindow(horizonMonths);
  const [selectedMonth, setSelectedMonth] = useState(initialMonth);
  const postingMonth = dateWindow.resolveMonth(selectedMonth);
  const postingShiftDates = schedule ? getMutualShiftDates(schedule, postingMonth, dateWindow.limit) : [];

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Mutuals"
      title="Create mutual posting"
      description="Choose the worker and shifts you want to place on the mutual board."
      size="lg"
      dismissible={!isSubmitting}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isSubmitting}>
            Cancel
          </Button>
          <Button variant="primary" onClick={onSubmit} loading={isSubmitting}>
            {isSubmitting ? "Posting..." : "Post mutual"}
          </Button>
        </>
      }
    >
      <>
        <div className="mutual-modal-fields">
          {viewer.role !== "worker" && canPostForOthers ? (
            <Select
              label="Post as"
              value={selectedPostingEmployeeId}
              onChange={(event) => onEmployeeChange(event.target.value)}
            >
              {allEmployees.map((employee) => (
                <option key={employee.id} value={employee.id}>
                  {employee.name}
                </option>
              ))}
            </Select>
          ) : (
            <div className="mutual-static-field">
              <span className="mutual-static-field__label">Post as</span>
              <strong className="mutual-static-field__value">
                {selectedPostingEmployee?.name ?? viewer.displayName}
              </strong>
            </div>
          )}

          <MutualPeriodFields label="Post" month={postingMonth} dateWindow={dateWindow} onChange={setSelectedMonth} />
        </div>

        <MutualDatePicker
          title="Shifts to swap"
          dates={postingShiftDates}
          selectedDates={postingDates}
          onToggle={onToggleDate}
          helper={selectedPostingEmployee ? `${postingDates.length} selected` : undefined}
        />
      </>
    </Modal>
  );
}

function CancelAcceptedMutualModal({
  posting,
  onCancel,
  onConfirm,
  isSubmitting,
}: {
  posting: MutualShiftPosting;
  onCancel: () => void;
  onConfirm: () => void;
  isSubmitting: boolean;
}) {
  if (typeof document === "undefined") {
    return null;
  }

  return (
    <Modal
      open
      onClose={onCancel}
      eyebrow="Mutuals"
      title="Cancel accepted mutual?"
      description={`Cancel this accepted mutual for ${posting.ownerEmployeeName}? This will restore the original schedule cells.`}
      // The cancellation rewrites schedule cells; hold the dialog while it runs.
      dismissible={!isSubmitting}
      footer={
        <>
          <Button variant="secondary" onClick={onCancel} disabled={isSubmitting}>
            Keep mutual
          </Button>
          <Button variant="destructive" onClick={onConfirm} loading={isSubmitting}>
            {isSubmitting ? "Cancelling..." : "Cancel mutual"}
          </Button>
        </>
      }
    >
      <div className="mutual-date-summary">
        {posting.dates.map((date, index) => (
          <span key={date} className="mutual-date-chip">
            {formatCardShift(date, posting.shiftKinds[index])}
          </span>
        ))}
      </div>
    </Modal>
  );
}

/**
 * Main mutual-shift workspace.
 *
 * This component renders the full swap lifecycle in one place:
 * - create open mutual posts
 * - browse and apply to existing posts
 * - accept offers
 * - review accepted and closed history
 */
export function MutualsPanel({
  snapshot,
  viewer,
}: {
  snapshot: MutualsSnapshot;
  viewer: AppSession;
}) {
  const canPostForOthers = viewer.role === "admin" || viewer.role === "leader";
  /**
   * The server provides the initial month snapshot, then the panel owns later
   * month switches so the postings board can refresh without remounting the
   * whole page or resetting the posting builder.
   */
  const [viewSnapshot, setViewSnapshot] = useState(snapshot);
  const [viewMonth, setViewMonth] = useState(snapshot.month);
  const businessToday = useBusinessToday();
  const employeeMap = useMemo(() => getEmployeeMap(snapshot.schedules), [snapshot.schedules]);
  const viewerEmployee = useMemo(
    () => (viewer.employeeId ? employeeMap[viewer.employeeId] ?? null : null),
    [employeeMap, viewer.employeeId],
  );
  const effectiveViewerScheduleId = viewerEmployee?.scheduleId ?? viewer.scheduleId ?? null;
  const allEmployees = useMemo(
    () =>
      snapshot.schedules
        .flatMap((schedule) => schedule.employees)
        .sort((left, right) => left.name.localeCompare(right.name)),
    [snapshot.schedules],
  );
  const [statusMessage, setStatusMessage] = useState("");
  const [search, setSearch] = useState("");
  const [selectedPostingEmployeeId, setSelectedPostingEmployeeId] = useState(
    canPostForOthers ? allEmployees[0]?.id ?? "" : viewer.employeeId ?? "",
  );
  const [postingDates, setPostingDates] = useState<string[]>([]);
  const [isPostModalOpen, setIsPostModalOpen] = useState(false);
  const [applyPostingId, setApplyPostingId] = useState<string | null>(null);
  const [cancelAcceptedPostingId, setCancelAcceptedPostingId] = useState<string | null>(null);
  const [applicationEmployeeId, setApplicationEmployeeId] = useState(
    viewer.role === "worker" ? viewer.employeeId ?? "" : allEmployees[0]?.id ?? "",
  );
  const [applicationDates, setApplicationDates] = useState<string[]>([]);
  const [isSubmitting, startTransition] = useTransition();
  const [isSettingsModalOpen, setIsSettingsModalOpen] = useState(false);
  const [draftSettings, setDraftSettings] = useState<MutualSettings>(snapshot.settings);
  const [isMonthLoading, startMonthTransition] = useTransition();

  const selectedPostingEmployee = selectedPostingEmployeeId ? employeeMap[selectedPostingEmployeeId] ?? null : null;
  const selectedPostingSchedule = selectedPostingEmployee
    ? snapshot.schedules.find((entry) => entry.id === selectedPostingEmployee.scheduleId) ?? null
    : null;
  const applyPosting = applyPostingId ? viewSnapshot.postings.find((posting) => posting.id === applyPostingId) ?? null : null;
  const cancelAcceptedPosting = cancelAcceptedPostingId
    ? viewSnapshot.postings.find((posting) => posting.id === cancelAcceptedPostingId) ?? null
    : null;

  const normalizedSearch = search.trim().toLowerCase();
  const searchedPostings = normalizedSearch
    ? viewSnapshot.postings.filter((posting) => {
        const involvedNames = [
          posting.ownerEmployeeName,
          ...posting.applications.map((application) => application.applicantEmployeeName),
        ];
        return involvedNames.some((name) => name?.toLowerCase().includes(normalizedSearch));
      })
    : viewSnapshot.postings;

  const openPostings = searchedPostings.filter((posting) => posting.status === "open");
  const pendingApprovalPostings = searchedPostings.filter((posting) => posting.status === "pending_leader_approval");
  // An accepted swap whose shifts have all been worked moves out of Accepted,
  // which is for exchanges that are still live. Completed is kept separate from
  // Closed: closed swaps never happened (withdrawn, cancelled, rejected).
  // Until the client resolves today's date nothing is treated as complete, so
  // the server and first client render agree.
  const isComplete = (posting: MutualShiftPosting) =>
    businessToday !== null && isMutualExchangeComplete(posting, businessToday);
  const acceptedPostings = searchedPostings.filter(
    (posting) => posting.status === "accepted" && !isComplete(posting),
  );
  const completedPostings = searchedPostings.filter(isComplete);
  const closedPostings = searchedPostings.filter(
    (posting) => !["open", "pending_leader_approval", "accepted"].includes(posting.status),
  );

  useEffect(() => {
    setViewSnapshot(snapshot);
    setViewMonth(snapshot.month);
  }, [snapshot]);

  useEffect(() => {
    setIsPostModalOpen(false);
  }, [viewMonth]);

  function syncMonthInUrl(nextMonth: string) {
    if (typeof window === "undefined") {
      return;
    }

    const nextUrl = new URL(window.location.href);
    nextUrl.searchParams.set("month", nextMonth);
    window.history.replaceState(null, "", nextUrl.toString());
  }

  function loadMutualsMonth(nextMonth: string) {
    beginNavigation("/mutuals", "year");
    startMonthTransition(async () => {
      setStatusMessage(`Loading ${formatYearLabel(nextMonth)} mutuals`);

      try {
        const response = await fetch(`/api/mutuals?month=${nextMonth}`, {
          cache: "no-store",
        });

        if (!response.ok) {
          throw new Error("Unable to load mutuals.");
        }

        const nextSnapshot = (await response.json()) as MutualsSnapshot;

        setViewSnapshot(nextSnapshot);
        setViewMonth(nextSnapshot.month);
        syncMonthInUrl(nextSnapshot.month);
        setApplyPostingId((current) =>
          current && nextSnapshot.postings.some((posting) => posting.id === current) ? current : null,
        );
        setStatusMessage(`Loaded ${formatYearLabel(nextSnapshot.month)} mutuals`);
      } catch {
        setStatusMessage("Could not load that year. Staying on your current mutuals view.");
      }
    });
  }

  function togglePostingDate(date: string) {
    setPostingDates((current) =>
      current.includes(date) ? current.filter((entry) => entry !== date) : [...current, date].sort(),
    );
  }

  function toggleApplicationDate(date: string) {
    setApplicationDates((current) =>
      current.includes(date) ? current.filter((entry) => entry !== date) : [...current, date].sort(),
    );
  }

  function resetApplication(postingId: string | null = null) {
    setApplyPostingId(postingId);
    setApplicationDates([]);

    if (postingId) {
      const posting = viewSnapshot.postings.find((entry) => entry.id === postingId);
      const defaultEmployee =
        viewer.role === "worker"
          ? viewer.employeeId ?? ""
          : allEmployees.find(
              (employee) =>
                employee.id !== posting?.ownerEmployeeId &&
                employee.scheduleId !== posting?.ownerScheduleId,
            )?.id ?? "";
      setApplicationEmployeeId(defaultEmployee);
    }
  }

  function handleCreatePosting() {
    if (!selectedPostingEmployeeId) {
      setStatusMessage("Select an employee first.");
      return;
    }

    startTransition(async () => {
      const result = await createMutualPosting({
        employeeId: selectedPostingEmployeeId,
        dates: postingDates,
      });

      setStatusMessage(result.message);

      if (result.ok) {
        setPostingDates([]);
        setIsPostModalOpen(false);
        loadMutualsMonth(postingDates[0].slice(0, 7));
      }
    });
  }

  function handleApply() {
    if (!applyPosting || !applicationEmployeeId) {
      setStatusMessage("Select a mutual posting and employee first.");
      return;
    }

    startTransition(async () => {
      const result = await applyToMutualPosting({
        postingId: applyPosting.id,
        employeeId: applicationEmployeeId,
        dates: applicationDates,
      });

      setStatusMessage(result.message);

      if (result.ok) {
        resetApplication(null);
        loadMutualsMonth(viewMonth);
      }
    });
  }

  function runAction(action: () => Promise<{ ok: boolean; message: string }>) {
    startTransition(async () => {
      const result = await action();
      setStatusMessage(result.message);

      if (result.ok) {
        teamPreviewCache.clear();
        setCancelAcceptedPostingId(null);
        loadMutualsMonth(viewMonth);
      }
    });
  }

  function confirmAction(message: string, action: () => Promise<{ ok: boolean; message: string }>) {
    if (typeof window !== "undefined" && !window.confirm(message)) {
      return;
    }

    runAction(action);
  }

  function handleYearChange(nextMonth: string) {
    loadMutualsMonth(nextMonth);
  }

  return (
    <section className="panel-frame mutuals-page">
      <WorkspaceMilestone month={viewSnapshot.month} count={viewSnapshot.postings.length} />
      <div className="panel-heading panel-heading--simple">
        <h1 className="panel-title">Mutuals</h1>
      </div>

      <div className="mutuals-toolbar">
        {/* Mutuals is organised by year, not month, so this stays mode="year".
            Only its position changes. */}
        <AppDateSelector
          mode="year"
          value={viewMonth}
          label="Mutuals year"
          triggerLabel={formatYearLabel(viewMonth)}
          disabled={isMonthLoading}
          className="mutuals-year-pager"
          onChange={handleYearChange}
        />

        <div className="mutuals-toolbar__search">
          <TextInput
            label="Search"
            type="search"
            placeholder="Search by worker name"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>

        <div className="mutuals-toolbar__actions">
          {viewer.role === "admin" ? (
            <IconButton
              variant="secondary"
              onClick={() => {
                setDraftSettings(viewSnapshot.settings);
                setIsSettingsModalOpen(true);
              }}
              label="Mutual settings"
              icon={<SettingsIcon />}
            />
          ) : null}
          <Button variant="primary" onClick={() => setIsPostModalOpen(true)} disabled={isSubmitting}>
            <PlusIcon />
            Create mutual posting
          </Button>
        </div>
      </div>

      <p className="mutuals-status" role="status" aria-live="polite">
        {statusMessage}
      </p>

      <section className="mutuals-section">
        <div className="mutuals-section__header">
          <h2 className="mutuals-section__title">Open mutuals</h2>
          <span className="mutuals-section__count">{openPostings.length}</span>
        </div>

        <div className="mutuals-grid">
          {openPostings.length > 0 ? (
            openPostings.map((posting) => {
              const canCancelPosting =
                viewer.role !== "worker" || viewer.employeeId === posting.ownerEmployeeId;
              const canApplyToPosting =
                viewer.employeeId !== posting.ownerEmployeeId &&
                (viewer.role !== "worker" || viewerEmployee?.scheduleId !== posting.ownerScheduleId);

              return (
                <article key={posting.id} className="mutual-open-card">
                  <div className="mutual-party">
                    <MutualAvatar name={posting.ownerEmployeeName} />
                    <div className="mutual-party__id">
                      <span className="mutual-eyebrow">Shift {posting.ownerScheduleName}</span>
                      <h3 className="mutual-party__name">{posting.ownerEmployeeName}</h3>
                    </div>
                  </div>

                  <div className="mutual-open-card__detail">
                    <div className="mutual-detail-block">
                      <span className="mutual-detail-block__label">Offering</span>
                      <MutualDateChips dates={posting.dates} shiftKinds={posting.shiftKinds} />
                    </div>

                    <div className="mutual-detail-block mutual-detail-block--applications">
                      <span className="mutual-detail-block__label">Applications</span>
                    {posting.applications.length > 0 ? (
                      posting.applications.map((application) => {
                        const canAccept =
                          application.status === "open" &&
                          (viewer.role === "admin" || viewer.employeeId === posting.ownerEmployeeId);
                        const canWithdraw = viewer.employeeId === application.applicantEmployeeId && application.status === "open";

                        return (
                          <div key={application.id} className="mutual-application-row">
                            <div>
                              <strong>{application.applicantEmployeeName}</strong>
                              <span>
                                Shift {application.applicantScheduleName} ·{" "}
                                {application.dates.map((date, index) => formatCardShift(date, application.shiftKinds[index])).join("; ")}
                              </span>
                            </div>
                            <div className="mutual-application-row__actions">
                              <Badge tone="neutral">{getStatusLabel(application.status)}</Badge>
                              {canAccept ? (
                                <Button
                                  variant="primary"
                                  size="sm"
                                  onClick={() =>
                                    runAction(() =>
                                      acceptMutualApplication({
                                        postingId: posting.id,
                                        applicationId: application.id,
                                      }),
                                    )
                                  }
                                  disabled={isSubmitting}
                                >
                                  Accept
                                </Button>
                              ) : null}
                              {canWithdraw ? (
                                <Button
                                  variant="secondary"
                                  size="sm"
                                  onClick={() =>
                                    runAction(() =>
                                      withdrawMutualApplication({
                                        postingId: posting.id,
                                        applicationId: application.id,
                                      }),
                                    )
                                  }
                                  disabled={isSubmitting}
                                >
                                  Delete offer
                                </Button>
                              ) : null}
                            </div>
                          </div>
                        );
                      })
                    ) : (
                      <span className="mutual-detail-block__empty">No applications yet.</span>
                    )}
                    </div>
                  </div>

                  <div className="mutual-open-card__actions">
                    <Badge tone={posting.status === "open" ? "info" : "neutral"}>
                      {getStatusLabel(posting.status)}
                    </Badge>

                    {canApplyToPosting ? (
                      <Button
                        variant="primary"
                        fullWidth
                        onClick={() => resetApplication(posting.id)}
                        disabled={isSubmitting}
                      >
                        Apply
                      </Button>
                    ) : null}

                    {canCancelPosting ? (
                      <Button
                        variant="secondary"
                        fullWidth
                        onClick={() =>
                          confirmAction(
                            `Cancel this open mutual for ${posting.ownerEmployeeName}?`,
                            () => withdrawMutualPosting({ postingId: posting.id }),
                          )
                        }
                        disabled={isSubmitting}
                      >
                        Cancel mutual
                      </Button>
                    ) : null}
                  </div>
                </article>
              );
            })
          ) : (
            <div className="empty-state">
              <strong>No open mutuals.</strong>
              <span>Post a shift group above to start a mutual swap.</span>
            </div>
          )}
        </div>
      </section>

      <section className="mutuals-section">
        <div className="mutuals-section__header">
          <h2 className="mutuals-section__title">Pending leader approval</h2>
          <span className="mutuals-section__count">{pendingApprovalPostings.length}</span>
        </div>

        <div className="mutuals-grid">
          {pendingApprovalPostings.length > 0 ? (
            pendingApprovalPostings.map((posting) => {
              const acceptedApplication = posting.applications.find((application) => application.id === posting.acceptedApplicationId);
              const canApproveOwner =
                Boolean(acceptedApplication) &&
                !posting.ownerLeaderApprovedAt &&
                (viewer.role === "admin" ||
                  (viewer.role === "leader" && effectiveViewerScheduleId === posting.ownerScheduleId));
              const canApproveApplicant =
                Boolean(acceptedApplication) &&
                !posting.applicantLeaderApprovedAt &&
                (viewer.role === "admin" ||
                  (viewer.role === "leader" && effectiveViewerScheduleId === acceptedApplication?.applicantScheduleId));

              return (
                <article key={posting.id} className="mutual-exchange-card">
                  <div className="mutual-exchange-card__header">
                    <div className="mutual-exchange-card__id">
                      <span className="mutual-eyebrow">Shift {posting.ownerScheduleName}</span>
                      <h3 className="mutual-exchange-card__title">
                        {posting.ownerEmployeeName}
                        {acceptedApplication ? ` ↔ ${acceptedApplication.applicantEmployeeName}` : ""}
                      </h3>
                    </div>
                    <Badge tone="warning">Pending approval</Badge>
                  </div>

                  <div className="mutual-exchange">
                    <MutualExchangeSide
                      name={posting.ownerEmployeeName}
                      dates={posting.dates}
                      shiftKinds={posting.shiftKinds}
                    />
                    {acceptedApplication ? (
                      <>
                        <span className="mutual-exchange__swap" aria-hidden="true">
                          <ExchangeIcon />
                        </span>
                        <MutualExchangeSide
                          name={acceptedApplication.applicantEmployeeName}
                          dates={acceptedApplication.dates}
                          shiftKinds={acceptedApplication.shiftKinds}
                        />
                      </>
                    ) : null}
                  </div>

                  <div className="mutual-approval-row">
                    <Badge tone="neutral">
                      {getLeaderApprovalLabel({
                        scheduleName: posting.ownerScheduleName,
                        approvedAt: posting.ownerLeaderApprovedAt,
                        approvedByName: posting.ownerLeaderApprovedByName,
                      })}
                    </Badge>
                    {acceptedApplication ? (
                      <Badge tone="neutral">
                        {getLeaderApprovalLabel({
                          scheduleName: acceptedApplication.applicantScheduleName,
                          approvedAt: posting.applicantLeaderApprovedAt,
                          approvedByName: posting.applicantLeaderApprovedByName,
                        })}
                      </Badge>
                    ) : null}
                  </div>

                  {canApproveOwner || canApproveApplicant ? (
                    <div className="mutual-card__actions mutual-card__actions--approval">
                      {acceptedApplication ? (
                        <Button
                          variant="primary"
                          className="mutual-approve-button mutual-approve-button--owner"
                          onClick={() =>
                            runAction(() =>
                              approveMutualPosting({
                                postingId: posting.id,
                                side: "owner",
                              }),
                            )
                          }
                          disabled={isSubmitting || !canApproveOwner}
                        >
                          {posting.ownerLeaderApprovedAt
                            ? `${posting.ownerScheduleName} approved`
                            : `Approve ${posting.ownerScheduleName}`}
                        </Button>
                      ) : null}
                      {acceptedApplication ? (
                        <Button
                          variant="primary"
                          className="mutual-approve-button mutual-approve-button--applicant"
                          onClick={() =>
                            runAction(() =>
                              approveMutualPosting({
                                postingId: posting.id,
                                side: "applicant",
                              }),
                            )
                          }
                          disabled={isSubmitting || !canApproveApplicant}
                        >
                          {posting.applicantLeaderApprovedAt
                            ? `${acceptedApplication.applicantScheduleName} approved`
                            : `Approve ${acceptedApplication.applicantScheduleName}`}
                        </Button>
                      ) : null}
                      <Button
                        variant="secondary"
                        className="mutual-reject-button"
                        onClick={() =>
                          confirmAction(
                            "Cancel this mutual and undo the swap? This cannot be undone.",
                            () => rejectMutualPosting({ postingId: posting.id }),
                          )
                        }
                        disabled={isSubmitting}
                      >
                        Cancel mutual
                      </Button>
                    </div>
                  ) : null}
                </article>
              );
            })
          ) : (
            <div className="empty-state">
              <strong>No mutuals waiting on leaders.</strong>
              <span>Employee-accepted swaps will appear here until both shift leaders approve them.</span>
            </div>
          )}
        </div>
      </section>

      <section className="mutuals-section">
        <div className="mutuals-section__header">
          <h2 className="mutuals-section__title">Accepted mutuals</h2>
          <span className="mutuals-section__count">{acceptedPostings.length}</span>
        </div>

        <div className="mutuals-grid">
          {acceptedPostings.length > 0 ? (
            acceptedPostings.map((posting) => {
              const acceptedApplication = posting.applications.find((application) => application.id === posting.acceptedApplicationId);

              return (
                <article key={posting.id} className="mutual-exchange-card">
                  <div className="mutual-exchange-card__header">
                    <div className="mutual-exchange-card__id">
                      <span className="mutual-eyebrow">Shift {posting.ownerScheduleName}</span>
                      <h3 className="mutual-exchange-card__title">
                        {posting.ownerEmployeeName}
                        {acceptedApplication ? ` ↔ ${acceptedApplication.applicantEmployeeName}` : ""}
                      </h3>
                    </div>
                    <Badge tone="success">Live</Badge>
                  </div>

                  <div className="mutual-exchange">
                    <MutualExchangeSide
                      name={posting.ownerEmployeeName}
                      dates={posting.dates}
                      shiftKinds={posting.shiftKinds}
                    />
                    {acceptedApplication ? (
                      <>
                        <span className="mutual-exchange__swap" aria-hidden="true">
                          <ExchangeIcon />
                        </span>
                        <MutualExchangeSide
                          name={acceptedApplication.applicantEmployeeName}
                          dates={acceptedApplication.dates}
                          shiftKinds={acceptedApplication.shiftKinds}
                        />
                      </>
                    ) : null}
                  </div>

                  {viewer.role === "leader" || viewer.role === "admin" ? (
                    <div className="mutual-card__actions">
                      <Button
                        variant="secondary"
                        onClick={() => setCancelAcceptedPostingId(posting.id)}
                        disabled={isSubmitting}
                      >
                        Cancel mutual
                      </Button>
                    </div>
                  ) : null}
                </article>
              );
            })
          ) : (
            <div className="empty-state">
              <strong>No accepted mutuals.</strong>
              <span>Live swaps will appear here after both shift leaders approve them.</span>
            </div>
          )}
        </div>
      </section>

      <section className="mutuals-section">
        <div className="mutuals-section__header">
          <h2 className="mutuals-section__title">Completed mutuals</h2>
          <span className="mutuals-section__count">{completedPostings.length}</span>
        </div>

        <div className="mutuals-grid">
          {completedPostings.length > 0 ? (
            completedPostings.map((posting) => {
              const acceptedApplication = posting.applications.find(
                (application) => application.id === posting.acceptedApplicationId,
              );

              return (
                <article key={posting.id} className="mutual-exchange-card mutual-exchange-card--closed">
                  <div className="mutual-exchange-card__header">
                    <div className="mutual-exchange-card__id">
                      <span className="mutual-eyebrow">Shift {posting.ownerScheduleName}</span>
                      <h3 className="mutual-exchange-card__title">
                        {posting.ownerEmployeeName}
                        {acceptedApplication ? ` ↔ ${acceptedApplication.applicantEmployeeName}` : ""}
                      </h3>
                    </div>
                    <Badge tone="neutral">Completed</Badge>
                  </div>

                  {/* The swap that was worked, not just the side that posted it. */}
                  <div className="mutual-exchange">
                    <MutualExchangeSide
                      name={posting.ownerEmployeeName}
                      dates={posting.dates}
                      shiftKinds={posting.shiftKinds}
                    />
                    {acceptedApplication ? (
                      <>
                        <span className="mutual-exchange__swap" aria-hidden="true">
                          <ExchangeIcon />
                        </span>
                        <MutualExchangeSide
                          name={acceptedApplication.applicantEmployeeName}
                          dates={acceptedApplication.dates}
                          shiftKinds={acceptedApplication.shiftKinds}
                        />
                      </>
                    ) : null}
                  </div>
                </article>
              );
            })
          ) : (
            <div className="empty-state">
              <strong>No completed mutuals.</strong>
              <span>Accepted swaps move here once both sides&apos; shifts have been worked.</span>
            </div>
          )}
        </div>
      </section>

      <section className="mutuals-section">
        <div className="mutuals-section__header">
          <h2 className="mutuals-section__title">Closed mutuals</h2>
          <span className="mutuals-section__count">{closedPostings.length}</span>
        </div>

        <div className="mutuals-grid mutuals-grid--closed">
          {closedPostings.length > 0 ? (
            closedPostings.map((posting) => (
              <article key={posting.id} className="mutual-exchange-card mutual-exchange-card--closed">
                <div className="mutual-exchange-card__header">
                  <div className="mutual-party">
                    <MutualAvatar name={posting.ownerEmployeeName} />
                    <div className="mutual-exchange-card__id">
                      <span className="mutual-eyebrow">Shift {posting.ownerScheduleName}</span>
                      <h3 className="mutual-exchange-card__title">{posting.ownerEmployeeName}</h3>
                    </div>
                  </div>
                  <Badge tone="neutral">{getStatusLabel(posting.status)}</Badge>
                </div>

                <MutualDateChips dates={posting.dates} shiftKinds={posting.shiftKinds} />
              </article>
            ))
          ) : (
            <div className="empty-state">
              <strong>No closed mutuals.</strong>
              <span>Leader-cancelled swaps will stay visible here for reference.</span>
            </div>
          )}
        </div>
      </section>

      {applyPosting ? (
        <MutualApplyModal
          viewer={viewer}
          snapshot={viewSnapshot}
          posting={applyPosting}
          selectedEmployeeId={applicationEmployeeId}
          selectedDates={applicationDates}
          onEmployeeChange={(employeeId) => {
            setApplicationEmployeeId(employeeId);
            setApplicationDates([]);
          }}
          onToggleDate={toggleApplicationDate}
          onClose={() => resetApplication(null)}
          onSubmit={handleApply}
          isSubmitting={isSubmitting}
        />
      ) : null}

      {isPostModalOpen ? (
        <MutualPostModal
          viewer={viewer}
          allEmployees={allEmployees}
          selectedPostingEmployee={selectedPostingEmployee}
          selectedPostingEmployeeId={selectedPostingEmployeeId}
          initialMonth={viewMonth}
          horizonMonths={viewSnapshot.settings.postingHorizonMonths}
          schedule={selectedPostingSchedule}
          postingDates={postingDates}
          canPostForOthers={canPostForOthers}
          onEmployeeChange={(employeeId) => {
            setSelectedPostingEmployeeId(employeeId);
            setPostingDates([]);
          }}
          onToggleDate={togglePostingDate}
          onClose={() => setIsPostModalOpen(false)}
          onSubmit={handleCreatePosting}
          isSubmitting={isSubmitting}
        />
      ) : null}

      {cancelAcceptedPosting ? (
        <CancelAcceptedMutualModal
          posting={cancelAcceptedPosting}
          onCancel={() => setCancelAcceptedPostingId(null)}
          onConfirm={() => runAction(() => cancelAcceptedMutual({ postingId: cancelAcceptedPosting.id }))}
          isSubmitting={isSubmitting}
        />
      ) : null}

      {isSettingsModalOpen ? (
        <MutualSettingsModal
          settings={draftSettings}
          isSaving={isSubmitting}
          onChange={(updater) => setDraftSettings((current) => updater(current))}
          onClose={() => setIsSettingsModalOpen(false)}
          onSave={() => {
            startTransition(async () => {
              const result = await saveMutualSettings(draftSettings);

              setStatusMessage(result.message);

              if (result.ok) {
                setIsSettingsModalOpen(false);
                loadMutualsMonth(viewMonth);
              }
            });
          }}
        />
      ) : null}
    </section>
  );
}
