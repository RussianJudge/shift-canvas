"use client";

import { WorkspaceMilestone } from "@/components/workspace-performance";
import { teamPreviewCache } from "@/components/team-preview-cache";

import type { ChangeEvent, ReactNode } from "react";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import dynamic from "next/dynamic";

import { getCompetencyRemovalImpacts, removeEmployee, savePersonnel } from "@/app/actions";
import { createAccountInvite, linkExistingAccountToEmployee, updateAccountRole } from "@/app/auth-actions";
import { Badge } from "@/components/ui/badge";
import { Button, IconButton } from "@/components/ui/button";
import { Select, TextInput } from "@/components/ui/field";
import { Modal } from "@/components/ui/modal";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { formatEmployeeDisplayName, splitEmployeeDisplayName } from "@/lib/employee-names";
import { mergeServerRows } from "@/lib/draft-sync";
import { deriveInitials } from "@/lib/initials";
import { ROLE_LABELS } from "@/lib/types";
import type {
  AppRole,
  AppSession,
  EmployeeAccount,
  PersonnelUpdate,
  SavePersonnelInput,
  SchedulerSnapshot,
} from "@/lib/types";

/**
 * Personnel editor with inline row editing and CSV import.
 *
 * This screen is intentionally stateful because admins often stage multiple row
 * edits, imports, adds, and removals before committing everything in one save.
 */
type EditableEmployee = {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  role: string;
  /** Empty string means the employee is active but not assigned to a shift yet. */
  scheduleId: string;
  competencyIds: string[];
};

type CsvImportRow = Record<string, string>;

type CsvPreviewRow = {
  key: string;
  name: string;
  role: string;
  shiftName: string;
  action: "Add" | "Update" | "Skip";
  notes: string[];
};

type PendingCsvImport = {
  employees: EditableEmployee[];
  rows: CsvPreviewRow[];
  summary: string;
};

type PendingAccountLink = {
  email: string;
  employeeId: string;
  employeeName: string;
  existingDisplayName: string;
  role: AppRole;
  firstName: string;
  lastName: string;
};

type CompetencyCleanupImpact = {
  id: string;
  type: "Primary schedule" | "Sub-schedule" | "Overtime claim";
  date: string;
  targetLabel: string;
  competencyLabel: string;
};

type PendingCompetencyRemoval = {
  employeeId: string;
  employeeName: string;
  competencyId: string;
  competencyLabel: string;
  impacts: CompetencyCleanupImpact[];
};

const PERSONNEL_AUTO_SAVE_DEBOUNCE_MS = 2500;
const AccountHealth = dynamic(() => import("@/components/account-health"), {
  loading: () => <p role="status">Loading account health...</p>,
});

/** Creates the unsaved row shown at the top of the table before add/save. */
function createDraftEmployee() {
  return {
    id: `emp-${crypto.randomUUID().slice(0, 8)}`,
    firstName: "",
    lastName: "",
    email: "",
    role: "Operator",
    scheduleId: "",
    competencyIds: [],
  };
}

function formatShortDate(isoDate: string) {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${isoDate}T00:00:00Z`));
}

function RemoveEmployeeModal({
  employeeName,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  employeeName: string;
  busy: boolean;
  error: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  if (typeof document === "undefined") {
    return null;
  }

  return (
    <Modal
      open
      onClose={onCancel}
      eyebrow="Personnel"
      title="Remove employee?"
      description={`Remove ${employeeName} from Personnel? This blocks sign-in, ends sessions, cancels outstanding invitations and clears work and overtime from today onward. Past records and the disabled login are kept.`}
      dismissible={!busy}
      size="sm"
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
          <Button variant="destructive" loading={busy} onClick={onConfirm}>
            Remove employee
          </Button>
        </>
      }
    >
      {error ? <p role="alert">{error}</p> : null}
    </Modal>
  );
}

function CompetencyCleanupWarningModal({
  removal,
  onCancel,
  onConfirm,
}: {
  removal: PendingCompetencyRemoval;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      open
      onClose={onCancel}
      eyebrow="Personnel"
      title="Remove competency?"
      description={`Removing ${removal.competencyLabel} from ${removal.employeeName} will delete the following saved shifts or overtime records.`}
      footer={
        <>
          <Button variant="secondary" onClick={onCancel}>
            Keep competency
          </Button>
          <Button variant="destructive" onClick={onConfirm}>
            Remove and delete listed records
          </Button>
        </>
      }
    >
      <div className="personnel-cleanup-list">
        {removal.impacts.map((impact) => (
          <div key={impact.id} className="personnel-cleanup-list__row">
            <div>
              <strong>{impact.type}</strong>
              <span>{impact.targetLabel}</span>
            </div>
            <div>
              <strong>{impact.competencyLabel}</strong>
              <span>{formatShortDate(impact.date)}</span>
            </div>
          </div>
        ))}
      </div>
    </Modal>
  );
}

function LinkExistingAccountModal({
  pendingLink,
  isSubmitting,
  onCancel,
  onConfirm,
}: {
  pendingLink: PendingAccountLink;
  isSubmitting: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      open
      onClose={onCancel}
      eyebrow="Personnel"
      title="Link existing account?"
      description={`${pendingLink.existingDisplayName || pendingLink.email} already has an account for ${pendingLink.email}. Link that account to ${pendingLink.employeeName} and assign the ${pendingLink.role} role?`}
      size="sm"
      // Matches the previous backdrop guard: no dismissal while linking.
      dismissible={!isSubmitting}
      footer={
        <>
          <Button variant="secondary" onClick={onCancel} disabled={isSubmitting}>
            Cancel
          </Button>
          <Button variant="primary" onClick={onConfirm} loading={isSubmitting}>
            {isSubmitting ? "Linking..." : "Link account"}
          </Button>
        </>
      }
    />
  );
}

/** Keeps UI sorting/search/display consistent while the editor stores split names. */
function getEditableEmployeeDisplayName(employee: Pick<EditableEmployee, "firstName" | "lastName">) {
  return formatEmployeeDisplayName({
    firstName: employee.firstName,
    lastName: employee.lastName,
  });
}

/** Normalizes CSV headers so import accepts a wide range of spreadsheet exports. */
function normalizeCsvHeader(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/** Normalizes a human-readable lookup value while keeping spaces intact. */
function normalizeLookupValue(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Normalizes a lookup value into a compact punctuation-free token. */
function normalizeCompactLookupValue(value: string) {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** Generates several equivalent lookup keys so CSV imports are forgiving. */
function createLookupVariants(value: string) {
  const variants = new Set<string>();
  const normalized = normalizeLookupValue(value);
  const compact = normalizeCompactLookupValue(value);

  if (normalized) {
    variants.add(normalized);
  }

  if (compact) {
    variants.add(compact);
  }

  return variants;
}

/** Builds all schedule aliases that a CSV import is allowed to match. */
function createScheduleLookupKeys(schedule: SchedulerSnapshot["schedules"][number]) {
  const variants = new Set<string>();
  const idSuffix = schedule.id.replace(/^schedule-/, "");

  [schedule.id, schedule.name, idSuffix, `shift ${schedule.name}`, `shift ${idSuffix}`].forEach((value) => {
    for (const variant of createLookupVariants(value)) {
      variants.add(variant);
    }
  });

  return [...variants];
}

/** Builds the accepted aliases for a competency during CSV import matching. */
function createCompetencyLookupKeys(competency: SchedulerSnapshot["competencies"][number]) {
  const variants = new Set<string>();
  const numericCode = competency.code.match(/^\d+$/)?.[0] ?? "";

  [competency.id, competency.code, competency.label].forEach((value) => {
    for (const variant of createLookupVariants(value)) {
      variants.add(variant);
    }
  });

  if (numericCode) {
    [`post ${numericCode}`, `p${numericCode}`].forEach((value) => {
      for (const variant of createLookupVariants(value)) {
        variants.add(variant);
      }
    });
  }

  return [...variants];
}

/** Accept both `Last, First` and `First Last` when matching people during imports. */
function createEmployeeLookupKeys(employee: Pick<EditableEmployee, "firstName" | "lastName">) {
  const variants = new Set<string>();
  const displayName = getEditableEmployeeDisplayName(employee);
  const naturalName = `${employee.firstName} ${employee.lastName}`.trim();

  [displayName, naturalName].forEach((value) => {
    for (const variant of createLookupVariants(value)) {
      variants.add(variant);
    }
  });

  return [...variants];
}

/** Minimal CSV parser that supports quoted cells for spreadsheet imports. */
function parseCsvText(text: string) {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let isQuoted = false;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];

    if (character === '"') {
      if (isQuoted && text[index + 1] === '"') {
        cell += '"';
        index += 1;
      } else {
        isQuoted = !isQuoted;
      }

      continue;
    }

    if (!isQuoted && character === ",") {
      row.push(cell.trim());
      cell = "";
      continue;
    }

    if (!isQuoted && (character === "\n" || character === "\r")) {
      if (character === "\r" && text[index + 1] === "\n") {
        index += 1;
      }

      row.push(cell.trim());
      cell = "";

      if (row.some((value) => value.length > 0)) {
        rows.push(row);
      }

      row = [];
      continue;
    }

    cell += character;
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
  }

  if (row.some((value) => value.length > 0)) {
    rows.push(row);
  }

  return rows;
}

function buildCsvObjects(text: string): CsvImportRow[] {
  const rows = parseCsvText(text);

  if (rows.length < 2) {
    return [];
  }

  const headers = rows[0].map(normalizeCsvHeader);

  return rows.slice(1).map((values) =>
    headers.reduce<CsvImportRow>((entry, header, index) => {
      if (header) {
        entry[header] = values[index]?.trim() ?? "";
      }

      return entry;
    }, {}),
  );
}

/** Returns the first non-empty CSV value from a set of possible header aliases. */
function pickCsvValue(row: CsvImportRow, aliases: string[]) {
  for (const alias of aliases) {
    const value = row[alias];

    if (value) {
      return value.trim();
    }
  }

  return "";
}

/** Splits a combined competency cell like `Lead|1|12` into separate values. */
function splitCompetencyValues(value: string) {
  return value
    .split(/[,;|/]+/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** Interprets spreadsheet-style truthy cells in matrix competency imports. */
function isTruthyCsvCell(value: string) {
  const normalized = value.trim().toLowerCase();

  return normalized === "yes" || normalized === "y" || normalized === "true" || normalized === "1" || normalized === "x";
}

/** Deep-clones editable employees so baseline state can be restored safely. */
function cloneEmployees(employees: EditableEmployee[]) {
  return employees.map((employee) => ({
    ...employee,
    competencyIds: [...employee.competencyIds],
  }));
}

/**
 * Order-insensitive content key for a server payload.
 *
 * Every revalidation mints a new snapshot, so object identity cannot tell a
 * genuine change from a re-render — and this panel's own autosave revalidates
 * `/personnel`. Normalizing first means "changed" has the same definition here
 * as it does for deciding what to save.
 */
function buildEmployeesSignature(employees: EditableEmployee[]) {
  return JSON.stringify(
    employees
      .map((employee) => normalizeEmployee(employee))
      .sort((left, right) => left.employeeId.localeCompare(right.employeeId)),
  );
}

/** Normalizes UI row state into the payload expected by the save action. */
function normalizeEmployee(employee: EditableEmployee): PersonnelUpdate {
  return {
    employeeId: employee.id,
    firstName: employee.firstName.trim(),
    lastName: employee.lastName.trim(),
    email: employee.email.trim().toLowerCase(),
    role: employee.role.trim() || "Operator",
    scheduleId: employee.scheduleId,
    competencyIds: [...employee.competencyIds].sort(),
  };
}

type EmployeeFieldIssues = {
  firstName?: string;
  lastName?: string;
  email?: string;
  scheduleId?: string;
};

function isValidEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

/** Returns column-specific validation messages so each warning can sit under its input. */
function getEmployeeFieldIssues(employee: EditableEmployee): EmployeeFieldIssues {
  const issues: EmployeeFieldIssues = {};

  if (!employee.firstName.trim()) {
    issues.firstName = "First name required";
  }

  if (!employee.lastName.trim()) {
    issues.lastName = "Last name required";
  }

  if (!employee.email.trim()) {
    issues.email = "Email required";
  } else if (!isValidEmail(employee.email)) {
    issues.email = "Enter a valid email";
  }

  return issues;
}

/** Flattens field-level validation back into a simple list for save gating logic. */
function getEmployeeIssues(employee: EditableEmployee) {
  return Object.values(getEmployeeFieldIssues(employee));
}

function PlusIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

function ChevronDownIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6 9l6 6l6-6" />
    </svg>
  );
}

function SettingsIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 8.25a3.75 3.75 0 1 1 0 7.5a3.75 3.75 0 0 1 0-7.5Z" />
      <path d="M19.5 12a7.46 7.46 0 0 0-.15-1.5l2.1-1.62l-2-3.46l-2.48 1a7.6 7.6 0 0 0-2.6-1.5L14 2.25h-4l-.38 2.67a7.6 7.6 0 0 0-2.6 1.5l-2.48-1l-2 3.46l2.1 1.62a7.4 7.4 0 0 0 0 3l-2.1 1.62l2 3.46l2.48-1a7.6 7.6 0 0 0 2.6 1.5l.38 2.67h4l.38-2.67a7.6 7.6 0 0 0 2.6-1.5l2.48 1l2-3.46l-2.1-1.62c.1-.49.15-.99.15-1.5Z" />
    </svg>
  );
}

function EmployeeSettingsModal({
  employee,
  emailIssue,
  inviteRole,
  canInviteElevatedRoles,
  account,
  hasMultipleAccounts,
  canChangeAccountRole,
  isSelfAccount,
  inviteLink,
  statusMessage,
  isBusy,
  onEmailChange,
  onInviteRoleChange,
  onAccountRoleChange,
  onSendInvite,
  onCopyLink,
  onRemove,
  onClose,
}: {
  employee: EditableEmployee;
  emailIssue?: string;
  inviteRole: AppRole;
  canInviteElevatedRoles: boolean;
  account: EmployeeAccount | null;
  hasMultipleAccounts: boolean;
  canChangeAccountRole: boolean;
  isSelfAccount: boolean;
  inviteLink: string;
  statusMessage: string;
  isBusy: boolean;
  onEmailChange: (next: string) => void;
  onInviteRoleChange: (next: AppRole) => void;
  onAccountRoleChange: (next: AppRole) => void;
  onSendInvite: () => void;
  onCopyLink: () => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Personnel"
      title={getEditableEmployeeDisplayName(employee)}
      // Matches the previous backdrop guard: no dismissal while an invite runs.
      dismissible={!isBusy}
      footer={
        <>
          <Button
            variant="secondary"
            onClick={onSendInvite}
            disabled={isBusy || hasMultipleAccounts || !employee.email.trim() || Boolean(emailIssue)}
          >
            {isBusy ? "Working..." : inviteLink ? "Resend sign-up link" : "Send sign-up link"}
          </Button>
          {inviteLink ? (
            <Button variant="secondary" onClick={onCopyLink} disabled={isBusy}>
              Copy link
            </Button>
          ) : null}
        </>
      }
    >
      <>
        <div className="personnel-modal-fields">
          <TextInput
            label="Email"
            type="email"
            value={employee.email}
            placeholder="email@company.com"
            disabled={isBusy}
            error={emailIssue}
            onChange={(event) => onEmailChange(event.target.value)}
          />

          <Select
            label="Invite as"
            value={inviteRole}
            disabled={isBusy || !canInviteElevatedRoles}
            onChange={(event) => onInviteRoleChange(event.target.value as AppRole)}
          >
            <option value="worker">Worker</option>
            {canInviteElevatedRoles ? <option value="leader">Leader</option> : null}
            {canInviteElevatedRoles ? <option value="admin">Admin</option> : null}
          </Select>
        </div>

        {hasMultipleAccounts ? (
          <p className="personnel-modal-status">
            {canChangeAccountRole
              ? "Multiple logins are linked. Review them in Account health before managing this account."
              : "Multiple logins are linked. Ask an administrator to review this employee."}
          </p>
        ) : account ? (
          <div className="personnel-account-role">
            <Select
              label="Account role"
              value={account.role}
              disabled={isBusy || !canChangeAccountRole || isSelfAccount}
              onChange={(event) => onAccountRoleChange(event.target.value as AppRole)}
            >
              {(["worker", "leader", "admin"] as AppRole[]).map((role) => (
                <option key={role} value={role}>
                  {ROLE_LABELS[role]}
                </option>
              ))}
            </Select>
            <p className="personnel-modal-status">
              {isSelfAccount
                ? "You cannot change your own role. Ask another admin."
                : canChangeAccountRole
                ? `Applies to the account signed in as ${account.email}.`
                : "Only admins can change an account role."}
            </p>
          </div>
        ) : null}

        {inviteLink ? (
          <TextInput
            label="Request verification email link"
            readOnly
            value={inviteLink}
            onFocus={(event) => event.currentTarget.select()}
          />
        ) : null}

        {statusMessage ? <p className="personnel-modal-status">{statusMessage}</p> : null}

        <div className="personnel-danger-zone">
          <div>
            <strong>Remove employee</strong>
            <span>Removes {getEditableEmployeeDisplayName(employee)} from Personnel.</span>
          </div>
          <Button variant="destructive" size="sm" onClick={onRemove}
            disabled={isBusy || isSelfAccount || (!canInviteElevatedRoles && (hasMultipleAccounts || (!!account && account.role !== "worker")))}>
            Remove
          </Button>
        </div>
      </>
    </Modal>
  );
}

function AddEmployeeModal({
  employee,
  fieldIssues,
  schedules,
  sendInvite,
  inviteRole,
  canInviteElevatedRoles,
  inviteLink,
  isSaving,
  onChange,
  onSendInviteChange,
  onInviteRoleChange,
  onCopyLink,
  onClose,
  onSubmit,
}: {
  employee: EditableEmployee;
  fieldIssues: EmployeeFieldIssues;
  schedules: SchedulerSnapshot["schedules"];
  sendInvite: boolean;
  inviteRole: AppRole;
  canInviteElevatedRoles: boolean;
  inviteLink: string;
  isSaving: boolean;
  onChange: (updater: (employee: EditableEmployee) => EditableEmployee) => void;
  onSendInviteChange: (next: boolean) => void;
  onInviteRoleChange: (next: AppRole) => void;
  onCopyLink: () => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const issues = Object.values(fieldIssues).filter(Boolean);

  /**
   * The employee is already saved by the time a link exists, so the form
   * below (still bound to local draft state) would silently do nothing if
   * edited. Swap to a plain confirmation view instead of leaving it live.
   */
  if (inviteLink) {
    return (
      <Modal
        open
        onClose={onClose}
        eyebrow="Personnel"
        title={`${getEditableEmployeeDisplayName(employee)} added`}
        description={`Invitation created for ${employee.email}. The employee must use their email to finish setup. This link lets them request another verification email.`}
        footer={
          <>
            <Button variant="secondary" onClick={onCopyLink}>
              Copy link
            </Button>
            <Button variant="primary" onClick={onClose}>
              Done
            </Button>
          </>
        }
      >
        <TextInput
          label="Request verification email link"
          readOnly
          value={inviteLink}
          onFocus={(event) => event.currentTarget.select()}
        />
      </Modal>
    );
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Personnel"
      title="Add an employee"
      size="lg"
      dismissible={!isSaving}
      footer={
        <>
          <Button variant="secondary" onClick={onClose} disabled={isSaving}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={onSubmit}
            loading={isSaving}
            disabled={issues.length > 0}
          >
            {isSaving ? "Saving..." : sendInvite ? "Add and invite" : "Add employee"}
          </Button>
        </>
      }
    >
      <>
        <div className="personnel-modal-fields">
          <TextInput
            label="First name"
            value={employee.firstName}
            disabled={isSaving}
            error={fieldIssues.firstName}
            onChange={(event) => onChange((current) => ({ ...current, firstName: event.target.value }))}
          />

          <TextInput
            label="Last name"
            value={employee.lastName}
            disabled={isSaving}
            error={fieldIssues.lastName}
            onChange={(event) => onChange((current) => ({ ...current, lastName: event.target.value }))}
          />

          <TextInput
            label="Email"
            type="email"
            value={employee.email}
            disabled={isSaving}
            error={fieldIssues.email}
            onChange={(event) => onChange((current) => ({ ...current, email: event.target.value }))}
          />

          <TextInput
            label="Role title"
            value={employee.role}
            placeholder="Operator"
            disabled={isSaving}
            onChange={(event) => onChange((current) => ({ ...current, role: event.target.value }))}
          />

          <Select
            label="Shift"
            value={employee.scheduleId}
            disabled={isSaving}
            error={fieldIssues.scheduleId}
            onChange={(event) => onChange((current) => ({ ...current, scheduleId: event.target.value }))}
          >
            <option value="">Unassigned</option>
            {schedules.map((schedule) => (
              <option key={schedule.id} value={schedule.id}>
                {schedule.name}
              </option>
            ))}
          </Select>

          <label className="subschedule-status-toggle">
            <input
              type="checkbox"
              checked={sendInvite}
              disabled={isSaving}
              onChange={(event) => onSendInviteChange(event.target.checked)}
            />
            <span>Send an account invite to this email</span>
          </label>

          {sendInvite ? (
            <Select
              label="Invite as"
              value={inviteRole}
              disabled={isSaving || !canInviteElevatedRoles}
              onChange={(event) => onInviteRoleChange(event.target.value as AppRole)}
            >
              <option value="worker">Worker</option>
              {canInviteElevatedRoles ? <option value="leader">Leader</option> : null}
              {canInviteElevatedRoles ? <option value="admin">Admin</option> : null}
            </Select>
          ) : null}
        </div>

        {issues.length > 0 ? <p className="personnel-modal-status">{issues[0]}</p> : null}
      </>
    </Modal>
  );
}

function PersonnelViews({
  viewer,
  isSaving,
  hasChanges,
  onSettings,
  children,
}: {
  viewer: AppSession;
  isSaving: boolean;
  hasChanges: boolean;
  onSettings: (employeeId: string) => void;
  children: ReactNode;
}) {
  const [view, setView] = useState<"directory" | "health">("directory");
  const showHealth = viewer.role === "admin" && view === "health";

  return (
    <>
      <div className="panel-heading personnel-heading">
        <h1 className="panel-title">Personnel</h1>
        {viewer.role === "admin" ? (
          <SegmentedControl<"directory" | "health">
            label="Personnel view"
            value={view}
            options={[
              { value: "directory", label: "Directory" },
              { value: "health", label: "Account health" },
            ]}
            onChange={setView}
          />
        ) : null}
      </div>

      {/* Switching views should not rebuild every employee and competency control. */}
      <div hidden={showHealth}>{children}</div>
      {showHealth ? (
        isSaving || hasChanges ? (
          <p role="status">{isSaving ? "Saving personnel changes..." :
            "Finish saving changes in the directory before reviewing accounts."}</p>
        ) : (
          <AccountHealth
            key={JSON.stringify([viewer.email, viewer.companyId, viewer.activeSiteId, viewer.activeBusinessAreaId])}
            onSettings={(employeeId) => {
              setView("directory");
              onSettings(employeeId);
            }}
          />
        )
      ) : null}
    </>
  );
}

export function PersonnelPanel({
  snapshot,
  viewer,
  accounts,
}: {
  snapshot: SchedulerSnapshot;
  viewer: AppSession;
  accounts: EmployeeAccount[];
}) {
  const router = useRouter();
  const csvInputRef = useRef<HTMLInputElement>(null);
  const actionsMenuRef = useRef<HTMLDivElement>(null);
  const lastPersonnelSaveSignatureRef = useRef("");
  /** The server payload the local rows were last synced from. */
  const appliedEmployeesSignatureRef = useRef<string | null>(null);
  const initialEmployees = useMemo<EditableEmployee[]>(
    () =>
      [
        ...snapshot.schedules.flatMap((schedule) =>
          schedule.employees.map((employee) => ({
            id: employee.id,
            firstName: employee.firstName,
            lastName: employee.lastName,
            email: employee.email ?? "",
            role: employee.role || "Operator",
            scheduleId: employee.scheduleId,
            competencyIds: employee.competencyIds,
          })),
        ),
        ...(snapshot.unassignedEmployees ?? []).map((employee) => ({
          id: employee.id,
          firstName: employee.firstName,
          lastName: employee.lastName,
          email: employee.email ?? "",
          role: employee.role || "Operator",
          scheduleId: "",
          competencyIds: employee.competencyIds,
        })),
      ],
    [snapshot],
  );

  const [employees, setEmployees] = useState(initialEmployees);
  const [baselineEmployees, setBaselineEmployees] = useState(initialEmployees);
  const [removalError, setRemovalError] = useState("");
  const [statusMessage, setStatusMessage] = useState("");
  const [search, setSearch] = useState("");
  const [selectedScheduleFilter, setSelectedScheduleFilter] = useState("all");
  const [selectedCompetencyFilter, setSelectedCompetencyFilter] = useState("all");
  const [pendingCsvImport, setPendingCsvImport] = useState<PendingCsvImport | null>(null);
  const [draftEmployee, setDraftEmployee] = useState<EditableEmployee | null>(null);
  const [sendInviteOnAdd, setSendInviteOnAdd] = useState(true);
  const [inviteRoleOnAdd, setInviteRoleOnAdd] = useState<AppRole>("worker");
  const [addInviteLink, setAddInviteLink] = useState("");
  const [pendingRemoveEmployeeId, setPendingRemoveEmployeeId] = useState<string | null>(null);
  const [settingsEmployeeId, setSettingsEmployeeId] = useState<string | null>(null);
  const [settingsInviteRole, setSettingsInviteRole] = useState<AppRole>("worker");
  const [settingsInviteLink, setSettingsInviteLink] = useState("");
  const [settingsStatusMessage, setSettingsStatusMessage] = useState("");
  const [pendingCompetencyRemoval, setPendingCompetencyRemoval] = useState<PendingCompetencyRemoval | null>(null);
  /** Which competency button is waiting on its impact check, so it can show it. */
  const [checkingCompetencyRemoval, setCheckingCompetencyRemoval] = useState<{
    employeeId: string;
    competencyId: string;
  } | null>(null);
  const [, startCompetencyCheckTransition] = useTransition();
  const [showActionsMenu, setShowActionsMenu] = useState(false);
  const [pendingAccountLink, setPendingAccountLink] = useState<PendingAccountLink | null>(null);
  const [isSaving, startSaveTransition] = useTransition();
  const [isLinkingExistingAccount, startLinkAccountTransition] = useTransition();
  const canInviteAdmin = viewer.role === "admin";
  const settingsAccounts = settingsEmployeeId
    ? accounts.filter(account => account.employeeId === settingsEmployeeId)
    : [];
  const scheduleNameById = useMemo(
    () => Object.fromEntries(snapshot.schedules.map((schedule) => [schedule.id, schedule.name])),
    [snapshot.schedules],
  );
  const subScheduleNameById = useMemo(
    () => Object.fromEntries(snapshot.subSchedules.map((subSchedule) => [subSchedule.id, subSchedule.name])),
    [snapshot.subSchedules],
  );
  const competencyLabelById = useMemo(
    () =>
      Object.fromEntries(
        snapshot.competencies.map((competency) => [
          competency.id,
          `${competency.code}${competency.label && competency.label !== competency.code ? ` · ${competency.label}` : ""}`,
        ]),
      ),
    [snapshot.competencies],
  );
  const baselineMap = useMemo(
    () => new Map(baselineEmployees.map((employee) => [employee.id, normalizeEmployee(employee)])),
    [baselineEmployees],
  );
  const dirtyEmployeeIds = useMemo(
    () =>
      new Set(
        employees
          .map((employee) => normalizeEmployee(employee))
          .filter((employee) => JSON.stringify(baselineMap.get(employee.employeeId)) !== JSON.stringify(employee))
          .map((employee) => employee.employeeId),
      ),
    [baselineMap, employees],
  );
  const invalidEmployeeIds = useMemo(
    () =>
      new Set(
        employees
          .filter((employee) => getEmployeeIssues(employee).length > 0)
          .map((employee) => employee.id),
      ),
    [employees],
  );
  const scheduleIdByLookup = useMemo(() => {
    const entries = snapshot.schedules.flatMap((schedule) =>
      createScheduleLookupKeys(schedule).map((key) => [key, schedule.id] as const),
    );

    return new Map(entries);
  }, [snapshot.schedules]);
  const competencyIdByLookup = useMemo(() => {
    const entries = snapshot.competencies.flatMap((competency) =>
      createCompetencyLookupKeys(competency).map((key) => [key, competency.id] as const),
    );

    return new Map(entries);
  }, [snapshot.competencies]);
  const csvReservedColumns = useMemo(
    () =>
      new Set([
        "id",
        "employee_id",
        "personnel_id",
        "name",
        "full_name",
        "first_name",
        "last_name",
        "email",
        "email_address",
        "employee",
        "employee_name",
        "role",
        "role_title",
        "title",
        "position",
        "shift",
        "schedule",
        "shift_code",
        "schedule_code",
        "pattern",
        "competencies",
        "competency",
        "posts",
        "post",
        "skills",
        "qualifications",
      ]),
    [],
  );

  const dirtyUpdates = useMemo(
    () =>
      employees
        .map((employee) => normalizeEmployee(employee))
        .filter((employee) => JSON.stringify(baselineMap.get(employee.employeeId)) !== JSON.stringify(employee)),
    [baselineMap, employees],
  );
  const hasChanges = dirtyUpdates.length > 0;
  const personnelSaveSignature = useMemo(() => JSON.stringify(dirtyUpdates), [dirtyUpdates]);

  /**
   * Adopts a changed server payload without discarding the viewer's work.
   *
   * This used to reset on the identity of `initialEmployees`, which changes on
   * every revalidation — including the one this panel's own autosave triggers.
   * The search, both filters, a staged CSV import, a half-typed new employee and
   * any row edited during the save round trip all went with it.
   *
   * So the sync runs only when the server data actually differs, and then merges
   * rather than replaces: rows the viewer has edited stay theirs, rows they
   * added that have not reached the server survive.
   */
  useEffect(() => {
    const signature = buildEmployeesSignature(initialEmployees);

    if (appliedEmployeesSignatureRef.current === null) {
      appliedEmployeesSignatureRef.current = signature;
      return;
    }

    if (signature === appliedEmployeesSignatureRef.current) {
      return;
    }

    appliedEmployeesSignatureRef.current = signature;

    setEmployees((current) =>
      cloneEmployees(
        mergeServerRows({
          serverRows: initialEmployees,
          localRows: current,
          baselineRows: baselineEmployees,
          getId: (employee) => employee.id,
          isEdited: (local) => dirtyEmployeeIds.has(local.id),
        }),
      ),
    );

    setBaselineEmployees(cloneEmployees(initialEmployees));
    lastPersonnelSaveSignatureRef.current = "";
  }, [baselineEmployees, dirtyEmployeeIds, initialEmployees]);


  useEffect(() => {
    if (!showActionsMenu) {
      return undefined;
    }

    function handlePointerDown(event: MouseEvent) {
      if (!actionsMenuRef.current?.contains(event.target as Node)) {
        setShowActionsMenu(false);
      }
    }

    function handleEscape(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setShowActionsMenu(false);
      }
    }

    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleEscape);

    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleEscape);
    };
  }, [showActionsMenu]);

  const hasValidationErrors = invalidEmployeeIds.size > 0;
  const draftEmployeeFieldIssues = draftEmployee ? getEmployeeFieldIssues(draftEmployee) : {};
  const settingsEmployee = settingsEmployeeId
    ? employees.find((employee) => employee.id === settingsEmployeeId) ?? null
    : null;
  const pendingRemoveEmployee = pendingRemoveEmployeeId
    ? employees.find((employee) => employee.id === pendingRemoveEmployeeId) ?? null
    : null;

  const visibleEmployees = useMemo(() => {
    const query = search.trim().toLowerCase();

    return [...employees]
      .filter((employee) => {
        if (
          selectedScheduleFilter !== "all" &&
          (selectedScheduleFilter === "unassigned" ? employee.scheduleId : employee.scheduleId !== selectedScheduleFilter)
        ) {
          return false;
        }

        if (
          selectedCompetencyFilter !== "all" &&
          !employee.competencyIds.includes(selectedCompetencyFilter)
        ) {
          return false;
        }

        if (!query) {
          return true;
        }

        return `${employee.firstName} ${employee.lastName} ${getEditableEmployeeDisplayName(employee)} ${employee.email} ${employee.role} ${scheduleNameById[employee.scheduleId] ?? ""}`
          .toLowerCase()
          .includes(query);
      })
      .sort(
        (left, right) =>
          (scheduleNameById[left.scheduleId] ?? "").localeCompare(scheduleNameById[right.scheduleId] ?? "") ||
          left.lastName.localeCompare(right.lastName) ||
          left.firstName.localeCompare(right.firstName),
      );
  }, [employees, scheduleNameById, search, selectedCompetencyFilter, selectedScheduleFilter]);

  const groupedEmployees = useMemo(() => {
    const counts = visibleEmployees.reduce<Record<string, number>>((totals, employee) => {
      const label = scheduleNameById[employee.scheduleId] ?? "Unassigned";
      totals[label] = (totals[label] ?? 0) + 1;
      return totals;
    }, {});

    return visibleEmployees.reduce<
      | Array<
          | { type: "group"; label: string; count: number }
          | { type: "employee"; value: EditableEmployee; group: string }
        >
    >((rows, employee, index) => {
      const currentScheduleName = scheduleNameById[employee.scheduleId] ?? "Unassigned";
      const previousScheduleName =
        index > 0 ? scheduleNameById[visibleEmployees[index - 1].scheduleId] ?? "Unassigned" : null;

      if (currentScheduleName !== previousScheduleName) {
        rows.push({ type: "group", label: currentScheduleName, count: counts[currentScheduleName] ?? 0 });
      }

      rows.push({ type: "employee", value: employee, group: currentScheduleName });
      return rows;
    }, []);
  }, [scheduleNameById, visibleEmployees]);

  /**
   * Collapsing only hides rows. Edited values live in `employees` state, so a
   * collapsed row keeps its unsaved changes and still autosaves.
   */
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());

  function toggleGroup(label: string) {
    setCollapsedGroups((current) => {
      const next = new Set(current);

      if (next.has(label)) {
        next.delete(label);
      } else {
        next.add(label);
      }

      return next;
    });
  }

  function updateEmployee(employeeId: string, updater: (employee: EditableEmployee) => EditableEmployee) {
    setEmployees((current) =>
      current.map((employee) => (employee.id === employeeId ? updater(employee) : employee)),
    );
  }

  function buildCompetencyRemovalImpacts(
    competencyId: string,
    impacts: {
      assignments: Array<{ scheduleId: string | null; date: string }>;
      subScheduleAssignments: Array<{ subScheduleId: string; date: string }>;
      overtimeClaims: Array<{ id: string; scheduleId: string | null; subScheduleId: string | null; date: string }>;
    },
  ) {
    const competencyLabel = competencyLabelById[competencyId] ?? "Removed competency";
    const mainScheduleImpacts = impacts.assignments.map<CompetencyCleanupImpact>((assignment) => ({
      id: `main:${assignment.scheduleId}:${assignment.date}:${competencyId}`,
      type: "Primary schedule",
      date: assignment.date,
      targetLabel: assignment.scheduleId
        ? `Shift ${scheduleNameById[assignment.scheduleId] ?? assignment.scheduleId}`
        : "Main schedule",
      competencyLabel,
    }));
    const subScheduleImpacts = impacts.subScheduleAssignments.map<CompetencyCleanupImpact>((assignment) => ({
      id: `sub:${assignment.subScheduleId}:${assignment.date}:${competencyId}`,
      type: "Sub-schedule",
      date: assignment.date,
      targetLabel: subScheduleNameById[assignment.subScheduleId] ?? "Sub-schedule",
      competencyLabel,
    }));
    const overtimeImpacts = impacts.overtimeClaims.map<CompetencyCleanupImpact>((claim) => ({
      id: `ot:${claim.id}`,
      type: "Overtime claim",
      date: claim.date,
      targetLabel: claim.subScheduleId
        ? subScheduleNameById[claim.subScheduleId] ?? "Sub-schedule"
        : claim.scheduleId
          ? `Shift ${scheduleNameById[claim.scheduleId] ?? claim.scheduleId}`
          : "Overtime",
      competencyLabel,
    }));

    return [...mainScheduleImpacts, ...subScheduleImpacts, ...overtimeImpacts].sort(
      (left, right) => left.date.localeCompare(right.date) || left.type.localeCompare(right.type),
    );
  }

  function toggleCompetency(employeeId: string, competencyId: string) {
    const employee = employees.find((entry) => entry.id === employeeId);

    if (!employee) {
      return;
    }

    const isSelected = employee.competencyIds.includes(competencyId);

    if (isSelected) {
      // What this would clear is read now rather than carried by the page, so
      // the removal waits on one small query instead of the roster's entire
      // assignment history loading on every visit.
      setCheckingCompetencyRemoval({ employeeId, competencyId });
      startCompetencyCheckTransition(async () => {
        const result = await getCompetencyRemovalImpacts({ employeeId, competencyId });

        setCheckingCompetencyRemoval(null);

        if (!result.ok) {
          setStatusMessage(result.message);
          return;
        }

        const impacts = buildCompetencyRemovalImpacts(competencyId, result);

        if (impacts.length > 0) {
          setPendingCompetencyRemoval({
            employeeId,
            employeeName: getEditableEmployeeDisplayName(employee),
            competencyId,
            competencyLabel: competencyLabelById[competencyId] ?? "Removed competency",
            impacts,
          });
          return;
        }

        updateEmployee(employeeId, (current) => ({
          ...current,
          competencyIds: current.competencyIds.filter((id) => id !== competencyId),
        }));
      });

      return;
    }

    updateEmployee(employeeId, (current) => ({
      ...current,
      competencyIds: isSelected
        ? current.competencyIds.filter((id) => id !== competencyId)
        : [...current.competencyIds, competencyId],
    }));
  }

  function confirmCompetencyRemoval() {
    if (!pendingCompetencyRemoval) {
      return;
    }

    const { employeeId, competencyId } = pendingCompetencyRemoval;

    setPendingCompetencyRemoval(null);
    updateEmployee(employeeId, (employee) => ({
      ...employee,
      competencyIds: employee.competencyIds.filter((id) => id !== competencyId),
    }));
  }

  useEffect(() => {
    if (!hasChanges) {
      return;
    }

    if (
      hasValidationErrors || pendingRemoveEmployeeId ||
      isSaving ||
      personnelSaveSignature === lastPersonnelSaveSignatureRef.current
    ) {
      return;
    }

    const employeeSnapshot = cloneEmployees(employees);
    const updates = dirtyUpdates;
    const signature = personnelSaveSignature;

    const timer = window.setTimeout(() => {
      lastPersonnelSaveSignatureRef.current = signature;
      setStatusMessage("Saving personnel changes automatically...");

      startSaveTransition(async () => {
        const result = await savePersonnel({
          updates,
          deletedEmployeeIds: [],
        } as SavePersonnelInput);

        setStatusMessage(result.ok ? "Personnel changes saved automatically." : result.message);

        if (result.ok) {
          teamPreviewCache.clear();
          setBaselineEmployees(employeeSnapshot);
        } else if (!result.needsRefresh) {
          lastPersonnelSaveSignatureRef.current = "";
        }
      });
    }, PERSONNEL_AUTO_SAVE_DEBOUNCE_MS);

    return () => window.clearTimeout(timer);
  }, [
    pendingRemoveEmployeeId,
    dirtyUpdates,
    employees,
    hasChanges,
    hasValidationErrors,
    isSaving,
    personnelSaveSignature,
    startSaveTransition,
  ]);

  function handleAddEmployee() {
    setShowActionsMenu(false);
    setDraftEmployee((current) => current ?? createDraftEmployee());
    setAddInviteLink("");
    setStatusMessage("");
  }

  /**
   * Saves the employee before inviting rather than letting autosave get to it.
   * `createAccountInvite` resolves the employee row by id and refuses when it
   * is missing, so the invite cannot be fired until the insert has landed.
   */
  function handleCreateEmployee() {
    if (!draftEmployee) {
      return;
    }

    const issues = getEmployeeIssues(draftEmployee);

    if (issues.length > 0) {
      setStatusMessage("Complete the new employee before adding them.");
      return;
    }

    const newEmployee = { ...draftEmployee };
    const shouldInvite = sendInviteOnAdd;
    const inviteRole = inviteRoleOnAdd;

    startSaveTransition(async () => {
      const saveResult = await savePersonnel({
        updates: [normalizeEmployee(newEmployee)],
        deletedEmployeeIds: [],
      } as SavePersonnelInput);

      if (!saveResult.ok) {
        setStatusMessage(saveResult.message);
        return;
      }

      teamPreviewCache.clear();
      setEmployees((current) => [{ ...newEmployee }, ...current]);
      setBaselineEmployees((current) => [{ ...newEmployee }, ...current]);

      if (!shouldInvite) {
        setDraftEmployee(null);
        setStatusMessage("Employee added.");
        return;
      }

      const inviteResult = await createAccountInvite({
        email: newEmployee.email,
        firstName: newEmployee.firstName,
        lastName: newEmployee.lastName,
        role: inviteRole,
        employeeId: newEmployee.id,
      });

      /**
       * An account already exists on that address, so it has to be linked to the
       * new employee rather than invited again.
       */
      if (
        !inviteResult.ok &&
        "requiresAccountLink" in inviteResult &&
        inviteResult.requiresAccountLink
      ) {
        setDraftEmployee(null);
        setPendingAccountLink({
          email: newEmployee.email.trim().toLowerCase(),
          employeeId: newEmployee.id,
          employeeName: getEditableEmployeeDisplayName(newEmployee),
          existingDisplayName:
            ("existingDisplayName" in inviteResult && inviteResult.existingDisplayName) ||
            newEmployee.email.trim().toLowerCase(),
          role: inviteRole,
          firstName: newEmployee.firstName,
          lastName: newEmployee.lastName,
        });
        setStatusMessage("Employee added. An account already uses that email — link it to continue.");
        return;
      }

      if (!inviteResult.ok) {
        setDraftEmployee(null);
        setStatusMessage(`Employee added, but the invite could not be sent: ${inviteResult.message}`);
        return;
      }

      /**
       * Keep the modal open so the admin can copy the sign-up link and send it
       * manually — the automated email invite isn't the only way it reaches the
       * new employee.
       */
      setAddInviteLink("inviteUrl" in inviteResult && inviteResult.inviteUrl ? inviteResult.inviteUrl : "");
      setStatusMessage("Employee added. " + inviteResult.message);
    });
  }

  async function handleCopyAddInviteLink() {
    if (!addInviteLink) {
      return;
    }

    try {
      await navigator.clipboard.writeText(addInviteLink);
      setStatusMessage("Sign-up link copied to clipboard.");
    } catch {
      setStatusMessage("Could not copy automatically. Select the link and copy it manually.");
    }
  }

  async function handleCsvImport(event: ChangeEvent<HTMLInputElement>) {
    setShowActionsMenu(false);
    const file = event.target.files?.[0];
    event.target.value = "";

    if (!file) {
      return;
    }

    const csvRows = buildCsvObjects(await file.text());

    if (csvRows.length === 0) {
      setStatusMessage("CSV import needs a header row and at least one employee.");
      return;
    }

    const nextEmployees = cloneEmployees(employees);
    const indexById = new Map(nextEmployees.map((employee, index) => [employee.id, index]));
    const indexByName = new Map(
      nextEmployees.flatMap((employee, index) =>
        createEmployeeLookupKeys(employee).map((key) => [key, index] as const),
      ),
    );
    const previewRows: CsvPreviewRow[] = [];
    const unknownSchedules = new Set<string>();
    const unknownCompetencies = new Set<string>();
    let importedCount = 0;
    let skippedCount = 0;

    for (const row of csvRows) {
      const csvId = pickCsvValue(row, ["id", "employee_id", "personnel_id"]);
      const csvName = pickCsvValue(row, ["name", "full_name", "employee", "employee_name"]);
      const csvFirstName = pickCsvValue(row, ["first_name", "first"]);
      const csvLastName = pickCsvValue(row, ["last_name", "last", "surname"]);
      const csvEmail = pickCsvValue(row, ["email", "email_address"]);
      const resolvedCsvName =
        csvName ||
        (csvFirstName || csvLastName
          ? formatEmployeeDisplayName({
              firstName: csvFirstName,
              lastName: csvLastName,
            })
          : "");
      const resolvedCsvNameParts = resolvedCsvName
        ? splitEmployeeDisplayName(resolvedCsvName)
        : {
            firstName: "",
            lastName: "",
          };
      const csvRole = pickCsvValue(row, ["role", "role_title", "title", "position"]);
      const csvShift = pickCsvValue(row, ["shift", "schedule", "shift_code", "schedule_code", "pattern"]);
      const csvCompetencies = pickCsvValue(row, [
        "competencies",
        "competency",
        "posts",
        "post",
        "skills",
        "qualifications",
      ]);
      const matrixCompetencyIds = Object.entries(row).flatMap(([header, value]) => {
        if (csvReservedColumns.has(header) || !isTruthyCsvCell(value)) {
          return [];
        }

        const competencyId = competencyIdByLookup.get(normalizeLookupValue(header));

        if (!competencyId) {
          unknownCompetencies.add(header);
          return [];
        }

        return competencyId;
      });

      if (!resolvedCsvName && !csvId) {
        skippedCount += 1;
        previewRows.push({
          key: `skip-${previewRows.length}`,
          name: "(blank row)",
          role: "",
          shiftName: "",
          action: "Skip",
          notes: ["Missing employee name or id"],
        });
        continue;
      }

      const matchedIndexById = csvId ? indexById.get(csvId) : undefined;
      const existingNameMatchIndex =
        resolvedCsvName
          ? createEmployeeLookupKeys(resolvedCsvNameParts)
              .map((key) => indexByName.get(key))
              .find((index): index is number => index !== undefined)
          : undefined;
      const matchedIndex = matchedIndexById ?? existingNameMatchIndex;
      const existing = matchedIndex === undefined ? null : nextEmployees[matchedIndex];
      const resolvedScheduleId = csvShift
        ? scheduleIdByLookup.get(normalizeLookupValue(csvShift)) ?? ""
        : "";

      const notes: string[] = [];

      if (csvShift && !resolvedScheduleId) {
        unknownSchedules.add(csvShift);
        notes.push(`Unknown shift "${csvShift}"`);
      }

      const listedCompetencyIds = splitCompetencyValues(csvCompetencies).flatMap((value) => {
        const competencyId = competencyIdByLookup.get(normalizeLookupValue(value));

        if (!competencyId) {
          unknownCompetencies.add(value);
          return [];
        }

        return competencyId;
      });
      const resolvedCompetencyIds = [...new Set([...matrixCompetencyIds, ...listedCompetencyIds])];

      if ((csvCompetencies || matrixCompetencyIds.length > 0) && resolvedCompetencyIds.length === 0) {
        notes.push("No valid competencies matched");
      }

      const nextEmployee: EditableEmployee = {
        id: existing?.id ?? (csvId || `emp-${crypto.randomUUID().slice(0, 8)}`),
        firstName: resolvedCsvNameParts.firstName || existing?.firstName || "New",
        lastName: resolvedCsvNameParts.lastName || existing?.lastName || "Employee",
        email: csvEmail.toLowerCase() || existing?.email || "",
        role: csvRole || existing?.role || "Operator",
        scheduleId: resolvedScheduleId || existing?.scheduleId || "",
        competencyIds:
          resolvedCompetencyIds.length > 0
            ? [...new Set(resolvedCompetencyIds)]
            : existing?.competencyIds ?? [],
      };

      if (matchedIndex === undefined) {
        nextEmployees.push(nextEmployee);
        const nextIndex = nextEmployees.length - 1;
        indexById.set(nextEmployee.id, nextIndex);
        createEmployeeLookupKeys(nextEmployee).forEach((key) => indexByName.set(key, nextIndex));
      } else {
        nextEmployees[matchedIndex] = nextEmployee;
        indexById.set(nextEmployee.id, matchedIndex);
        createEmployeeLookupKeys(nextEmployee).forEach((key) => indexByName.set(key, matchedIndex));
      }

      importedCount += 1;

      previewRows.push({
        key: nextEmployee.id,
        name: getEditableEmployeeDisplayName(nextEmployee),
        role: nextEmployee.role,
        shiftName: scheduleNameById[nextEmployee.scheduleId] ?? "No shift assigned",
        action: existing ? "Update" : "Add",
        notes,
      });
    }

    const details = [
      importedCount > 0 ? `${importedCount} row${importedCount === 1 ? "" : "s"} ready` : "",
      skippedCount > 0 ? `${skippedCount} skipped` : "",
      unknownSchedules.size > 0 ? `Unknown shifts: ${[...unknownSchedules].slice(0, 3).join(", ")}` : "",
      unknownCompetencies.size > 0
        ? `Unknown competencies: ${[...unknownCompetencies].slice(0, 3).join(", ")}`
        : "",
    ]
      .filter(Boolean)
      .join(" · ");

    setPendingCsvImport({
      employees: nextEmployees,
      rows: previewRows,
      summary: details || "CSV import ready to apply.",
    });
    setStatusMessage("Review the CSV preview, then apply it.");
  }

  function applyPendingImport() {
    if (!pendingCsvImport) {
      return;
    }

    setEmployees(pendingCsvImport.employees);
    setStatusMessage(pendingCsvImport.summary);
    setPendingCsvImport(null);
  }

  /**
   * The employee has to exist in the database before an invite can reference it,
   * so a freshly typed email is saved first rather than left to autosave.
   */
  function handleAccountRoleChange(employeeId: string, role: AppRole) {
    startSaveTransition(async () => {
      setSettingsStatusMessage("");

      const result = await updateAccountRole({ employeeId, role });

      setSettingsStatusMessage(result.message);

      if (result.ok) {
        // The action revalidates /personnel, so the incoming accounts prop is
        // what re-renders the control; nothing is mirrored in local state.
        router.refresh();
      }
    });
  }

  function handleSendSettingsInvite(employee: EditableEmployee) {
    startSaveTransition(async () => {
      setSettingsStatusMessage("");

      if (JSON.stringify(baselineMap.get(employee.id)) !== JSON.stringify(normalizeEmployee(employee))) {
        const saveResult = await savePersonnel({
          updates: [normalizeEmployee(employee)],
          deletedEmployeeIds: [],
        } as SavePersonnelInput);

        if (!saveResult.ok) {
          setSettingsStatusMessage(saveResult.message);
          return;
        }

        teamPreviewCache.clear();
        setBaselineEmployees((current) =>
          current.map((entry) => (entry.id === employee.id ? { ...employee } : entry)),
        );
      }

      const result = await createAccountInvite({
        email: employee.email,
        firstName: employee.firstName,
        lastName: employee.lastName,
        role: settingsInviteRole,
        employeeId: employee.id,
      });

      if (!result.ok && "requiresAccountLink" in result && result.requiresAccountLink) {
        setPendingAccountLink({
          email: employee.email.trim().toLowerCase(),
          employeeId: employee.id,
          employeeName: getEditableEmployeeDisplayName(employee),
          existingDisplayName:
            ("existingDisplayName" in result && result.existingDisplayName) || employee.email.trim().toLowerCase(),
          role: settingsInviteRole,
          firstName: employee.firstName,
          lastName: employee.lastName,
        });
        setSettingsEmployeeId(null);
        setStatusMessage("An account already uses that email — link it to continue.");
        return;
      }

      setSettingsStatusMessage(result.message);
      setSettingsInviteLink(result.ok && "inviteUrl" in result && result.inviteUrl ? result.inviteUrl : "");
    });
  }

  async function handleCopySettingsInviteLink() {
    if (!settingsInviteLink) {
      return;
    }

    try {
      await navigator.clipboard.writeText(settingsInviteLink);
      setSettingsStatusMessage("Sign-up link copied to clipboard.");
    } catch {
      setSettingsStatusMessage("Could not copy automatically. Select the link and copy it manually.");
    }
  }

  function handleConfirmRemoveEmployee() {
    if (!pendingRemoveEmployee || isSaving) return;
    const employeeId = pendingRemoveEmployee.id;
    setRemovalError("");
    startSaveTransition(async () => {
      try {
        const result = baselineMap.has(employeeId) ? await removeEmployee(employeeId)
          : { ok: true, message: "Unsaved row discarded." };
        if (!result.ok) {
          setRemovalError(result.message);
          return;
        }
        teamPreviewCache.clear();
        setEmployees(current => current.filter(employee => employee.id !== employeeId));
        setBaselineEmployees(current => current.filter(employee => employee.id !== employeeId));
        setPendingRemoveEmployeeId(null);
        setStatusMessage(result.message);
      } catch {
        setRemovalError("Could not confirm removal. Refresh Personnel to check before retrying.");
      }
    });
  }

  function handleConfirmLinkExistingAccount() {
    if (!pendingAccountLink) {
      return;
    }

    startLinkAccountTransition(async () => {
      const result = await linkExistingAccountToEmployee({
        email: pendingAccountLink.email,
        firstName: pendingAccountLink.firstName,
        lastName: pendingAccountLink.lastName,
        role: pendingAccountLink.role,
        employeeId: pendingAccountLink.employeeId,
      });

      setStatusMessage(result.message);

      if (result.ok) {
        setPendingAccountLink(null);
      }
    });
  }


  return (
    <>
    <section className="panel-frame">
      <WorkspaceMilestone count={visibleEmployees.length} />
      <PersonnelViews
        viewer={viewer}
        isSaving={isSaving}
        hasChanges={hasChanges}
        onSettings={(employeeId) => {
          setSettingsInviteRole("worker");
          setSettingsEmployeeId(employeeId);
        }}
      >
      <div className="personnel-toolbar">
        <div className="personnel-toolbar__filters">
          <TextInput
            label="Search"
            type="search"
            placeholder="Search employees"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />

          <Select
            label="Shift"
            value={selectedScheduleFilter}
            onChange={(event) => setSelectedScheduleFilter(event.target.value)}
          >
            <option value="all">All shifts</option>
            <option value="unassigned">Unassigned</option>
            {snapshot.schedules.map((schedule) => (
              <option key={schedule.id} value={schedule.id}>
                {schedule.name}
              </option>
            ))}
          </Select>

          <Select
            label="Competency"
            value={selectedCompetencyFilter}
            onChange={(event) => setSelectedCompetencyFilter(event.target.value)}
          >
            <option value="all">All competencies</option>
            {snapshot.competencies.map((competency) => (
              <option key={competency.id} value={competency.id}>
                {competency.code}
              </option>
            ))}
          </Select>
        </div>

        <div className="personnel-toolbar__actions">
          <div className="personnel-actions-menu" ref={actionsMenuRef}>
            <Button
              variant="secondary"
              aria-haspopup="menu"
              aria-expanded={showActionsMenu}
              onClick={() => setShowActionsMenu((current) => !current)}
            >
              Actions
              <ChevronDownIcon />
            </Button>
            {showActionsMenu ? (
              <div className="personnel-actions-menu__panel" role="menu" aria-label="Personnel actions">
                <button
                  type="button"
                  role="menuitem"
                  className="personnel-actions-menu__item"
                  onClick={() => {
                    setShowActionsMenu(false);
                    csvInputRef.current?.click();
                  }}
                >
                  Import CSV
                </button>
              </div>
            ) : null}
          </div>

          <Button variant="primary" onClick={handleAddEmployee}>
            <PlusIcon />
            Add employee
          </Button>
        </div>

        <input
          ref={csvInputRef}
          className="sr-only"
          type="file"
          accept=".csv,text/csv"
          onChange={handleCsvImport}
        />
      </div>

      <div className="personnel-directory-heading">
        <div>
          <h2 className="personnel-directory-heading__title">Personnel directory</h2>
          <p className="personnel-directory-heading__subtitle">
            Manage employee assignments and qualifications
          </p>
        </div>
        <span className="personnel-directory-heading__count">
          {visibleEmployees.length} {visibleEmployees.length === 1 ? "employee" : "employees"}
        </span>
      </div>

      <p className="personnel-status" role="status" aria-live="polite">
        {hasValidationErrors
          ? "Fix highlighted rows before autosave can continue."
          : isSaving
          ? pendingRemoveEmployeeId ? "Removing employee..." : "Saving personnel changes automatically..."
          : statusMessage}
      </p>


      {pendingCsvImport ? (
        <section className="import-preview">
          <div className="import-preview__header">
            <div>
              <strong>CSV Preview</strong>
              <p>{pendingCsvImport.summary}</p>
            </div>
            <div className="personnel-import-actions">
              <Button variant="secondary" onClick={() => setPendingCsvImport(null)}>
                Cancel import
              </Button>
              <Button variant="primary" onClick={applyPendingImport}>
                Apply import
              </Button>
            </div>
          </div>
          <div className="import-preview__rows">
            {pendingCsvImport.rows.slice(0, 10).map((row) => (
              <div key={row.key} className="import-preview__row">
                <strong>{row.name}</strong>
                <span>{row.action}</span>
                <span>{row.shiftName || "No shift"}</span>
                <span>{row.notes.join(" · ") || row.role}</span>
              </div>
            ))}
            {pendingCsvImport.rows.length > 10 ? (
              <p className="toolbar-status">Showing 10 of {pendingCsvImport.rows.length} preview rows.</p>
            ) : null}
          </div>
        </section>
      ) : null}

      <div className="personnel-table-wrap">
        <table className="personnel-table">
          <thead>
            <tr>
              <th className="column-avatar">
                <span className="sr-only">Employee</span>
              </th>
              <th className="column-name">First name</th>
              <th className="column-name">Last name</th>
              <th className="column-shift">Shift</th>
              <th className="column-competencies">Competencies</th>
              <th className="column-actions">
                <span className="sr-only">Settings</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {groupedEmployees.map((entry) =>
              entry.type === "group" ? (
                <tr key={`group-${entry.label}`} className="table-group-row">
                  <td colSpan={6}>
                    <button
                      type="button"
                      className="personnel-group-toggle"
                      aria-expanded={!collapsedGroups.has(entry.label)}
                      onClick={() => toggleGroup(entry.label)}
                    >
                      <ChevronDownIcon
                        className={`personnel-group-toggle__chevron ${
                          collapsedGroups.has(entry.label) ? "personnel-group-toggle__chevron--collapsed" : ""
                        }`}
                      />
                      <span className="personnel-group-toggle__label">
                        {entry.label === "Unassigned" ? entry.label : `Shift ${entry.label}`}
                      </span>
                      <span className="personnel-group-toggle__count">{entry.count}</span>
                    </button>
                  </td>
                </tr>
              ) : collapsedGroups.has(entry.group) ? null : (
                <tr
                  key={entry.value.id}
                  className={`${dirtyEmployeeIds.has(entry.value.id) ? "table-row--dirty" : ""} ${
                    invalidEmployeeIds.has(entry.value.id) ? "table-row--invalid" : ""
                  }`}
                >
                  {(() => {
                    const fieldIssues = getEmployeeFieldIssues(entry.value);
                    // Built from the name fields, not the display name: that is
                    // "Last, First", which would produce reversed initials.
                    const initials = deriveInitials(
                      `${entry.value.firstName} ${entry.value.lastName}`.trim(),
                    );

                    return (
                      <>
                  <td className="column-avatar">
                    {initials ? (
                      <span className="personnel-avatar" aria-hidden="true">
                        {initials}
                      </span>
                    ) : null}
                  </td>
                  <td className="column-name">
                    <div className="table-input-stack">
                      <input
                        className="table-input"
                        value={entry.value.firstName}
                        onChange={(event) =>
                          updateEmployee(entry.value.id, (current) => ({
                            ...current,
                            firstName: event.target.value,
                          }))
                        }
                      />
                      {fieldIssues.firstName ? <p className="row-issue">{fieldIssues.firstName}</p> : null}
                    </div>
                  </td>
                  <td className="column-name">
                    <div className="table-input-stack">
                      <input
                        className="table-input"
                        value={entry.value.lastName}
                        onChange={(event) =>
                          updateEmployee(entry.value.id, (current) => ({
                            ...current,
                            lastName: event.target.value,
                          }))
                        }
                      />
                      {fieldIssues.lastName ? <p className="row-issue">{fieldIssues.lastName}</p> : null}
                    </div>
                  </td>
                  <td className="column-shift">
                    <div className="table-input-stack">
                      <select
                        className="table-select"
                        value={entry.value.scheduleId}
                        onChange={(event) =>
                          updateEmployee(entry.value.id, (current) => ({
                            ...current,
                            scheduleId: event.target.value,
                          }))
                        }
                      >
                        <option value="">No shift assigned</option>
                        {snapshot.schedules.map((schedule) => (
                          <option key={schedule.id} value={schedule.id}>
                            {schedule.name}
                          </option>
                        ))}
                      </select>
                      {fieldIssues.scheduleId ? <p className="row-issue">{fieldIssues.scheduleId}</p> : null}
                    </div>
                  </td>
                  <td className="column-competencies">
                    <div className="table-pills table-pills--editable">
                      {snapshot.competencies.map((competency) => {
                        const isSelected = entry.value.competencyIds.includes(competency.id);
                        const isChecking =
                          checkingCompetencyRemoval?.employeeId === entry.value.id &&
                          checkingCompetencyRemoval.competencyId === competency.id;

                        return (
                          <button
                            type="button"
                            key={competency.id}
                            disabled={isChecking}
                            aria-busy={isChecking}
                            onClick={() => toggleCompetency(entry.value.id, competency.id)}
                            className={`legend-pill legend-pill--${competency.colorToken.toLowerCase()} ${
                              isSelected ? "legend-pill--selected" : "legend-pill--muted"
                            }`}
                            title={competency.label}
                          >
                            {competency.code}
                          </button>
                        );
                      })}
                    </div>
                  </td>
                  <td className="column-actions">
                    <div className="table-actions-cell">
                      {/* Everyone who can open this page can manage an employee.
                          The dialog gates the elevated invite roles itself. */}
                      <IconButton
                        variant="subtle"
                        size="sm"
                        label={`Settings for ${getEditableEmployeeDisplayName(entry.value)}`}
                        icon={<SettingsIcon />}
                        onClick={() => setSettingsEmployeeId(entry.value.id)}
                      />
                    </div>
                  </td>
                      </>
                    );
                  })()}
                </tr>
              ),
            )}
            {groupedEmployees.length === 0 ? (
              <tr>
                <td colSpan={5}>
                  <div className="empty-state">
                    <strong>No employees matched that filter.</strong>
                    <span>Try a different search term, shift, or competency filter.</span>
                  </div>
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      </PersonnelViews>
    </section>

    {draftEmployee ? (
      <AddEmployeeModal
        employee={draftEmployee}
        fieldIssues={draftEmployeeFieldIssues}
        schedules={snapshot.schedules}
        sendInvite={sendInviteOnAdd}
        inviteRole={inviteRoleOnAdd}
        canInviteElevatedRoles={canInviteAdmin}
        inviteLink={addInviteLink}
        isSaving={isSaving}
        onChange={(updater) => setDraftEmployee((current) => (current ? updater(current) : current))}
        onSendInviteChange={setSendInviteOnAdd}
        onInviteRoleChange={setInviteRoleOnAdd}
        onCopyLink={handleCopyAddInviteLink}
        onClose={() => {
          setDraftEmployee(null);
          setAddInviteLink("");
        }}
        onSubmit={handleCreateEmployee}
      />
    ) : null}
    {settingsEmployee ? (
      <EmployeeSettingsModal
        employee={settingsEmployee}
        emailIssue={getEmployeeFieldIssues(settingsEmployee).email}
        inviteRole={settingsInviteRole}
        canInviteElevatedRoles={canInviteAdmin}
        account={settingsAccounts.length === 1 ? settingsAccounts[0] : null}
        hasMultipleAccounts={settingsAccounts.length > 1}
        canChangeAccountRole={canInviteAdmin}
        isSelfAccount={
          settingsEmployee.id === viewer.employeeId ||
          settingsAccounts.some(account => account.email.toLowerCase() === viewer.email.toLowerCase())
        }
        onAccountRoleChange={(role) => handleAccountRoleChange(settingsEmployee.id, role)}
        inviteLink={settingsInviteLink}
        statusMessage={settingsStatusMessage}
        isBusy={isSaving}
        onEmailChange={(next) =>
          updateEmployee(settingsEmployee.id, (current) => ({ ...current, email: next }))
        }
        onInviteRoleChange={setSettingsInviteRole}
        onSendInvite={() => handleSendSettingsInvite(settingsEmployee)}
        onCopyLink={handleCopySettingsInviteLink}
        onRemove={() => {
          setSettingsEmployeeId(null);
          setRemovalError("");
          setPendingRemoveEmployeeId(settingsEmployee.id);
        }}
        onClose={() => {
          setSettingsEmployeeId(null);
          setSettingsInviteLink("");
          setSettingsStatusMessage("");
        }}
      />
    ) : null}
    {pendingRemoveEmployee ? (
      <RemoveEmployeeModal
        employeeName={getEditableEmployeeDisplayName(pendingRemoveEmployee)}
        busy={isSaving}
        error={removalError}
        onCancel={() => setPendingRemoveEmployeeId(null)}
        onConfirm={handleConfirmRemoveEmployee}
      />
    ) : null}
    {pendingCompetencyRemoval ? (
      <CompetencyCleanupWarningModal
        removal={pendingCompetencyRemoval}
        onCancel={() => setPendingCompetencyRemoval(null)}
        onConfirm={confirmCompetencyRemoval}
      />
    ) : null}
    {pendingAccountLink ? (
      <LinkExistingAccountModal
        pendingLink={pendingAccountLink}
        isSubmitting={isLinkingExistingAccount}
        onCancel={() => setPendingAccountLink(null)}
        onConfirm={handleConfirmLinkExistingAccount}
      />
    ) : null}
    </>
  );
}
