"use client";

import { useEffect, useState } from "react";
import { deleteArchivedLogin, loadAccountHealth, repairAccountHealth } from "@/app/personnel/account-health-actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, TextInput } from "@/components/ui/field";
import { Modal } from "@/components/ui/modal";
import { ROLE_LABELS } from "@/lib/types";
import type { HealthIssue, HealthReport, HealthRow } from "@/lib/account-health";

const categories = {
  identity: "Check identity",
  duplicate: "Multiple logins",
  unlinked: "Unlinked login",
  email: "Email mismatch",
  missing: "No linked login",
  standalone: "Standalone admin",
  archived: "Disabled login",
} satisfies Record<HealthIssue, string>;
const actionLabels = { link: "Link account", unlink: "Detach login", delete: "Delete login" };
type Row = HealthRow & { revision: string };
type Pending = { row: Row; login: Row["accounts"][number] };

function Confirmation({ pending, busy, onClose, onConfirm }: {
  pending: Pending;
  busy: boolean;
  onClose: () => void;
  onConfirm: (confirmation: string) => void;
}) {
  const [confirmation, setConfirmation] = useState("");
  const { login, row: { employee, accounts } } = pending;
  if (!employee || !login.action) return null;
  const remaining = accounts.filter(a => a.id !== login.id).map(a => a.email).join(", ");
  const messages = {
    delete: `Permanently delete the disabled login ${login.email} for ${employee.name}? This cannot be undone. The employee's past work will remain.`,
    link: `Confirm that ${login.email} belongs to ${employee.name}. This login will gain access to their employee records and personal schedule. The ${ROLE_LABELS[login.role]} role will not change.`,
    unlink: `Remove ${login.email} from ${employee.name}? This ends mobile sessions and blocks workspace access until the login is linked again. The account is not deleted. Still linked: ${remaining}.`,
  };
  return (
    <Modal open size="sm" eyebrow="Account health" title={actionLabels[login.action] + "?"}
      description={messages[login.action]} onClose={onClose} dismissible={!busy}
      footer={
        <>
          <Button disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant={login.action === "link" ? "primary" : "destructive"}
            disabled={busy || (login.action === "delete" && confirmation.trim().toLowerCase() !== login.email.toLowerCase())}
            loading={busy} onClick={() => onConfirm(confirmation)}>
            {actionLabels[login.action]}
          </Button>
        </>
      }
    >
      {login.action === "delete" ? (
        <TextInput label="Type the login email to confirm" type="email" autoComplete="off" disabled={busy}
          value={confirmation} onChange={event => setConfirmation(event.target.value)} />
      ) : null}
    </Modal>
  );
}

export default function AccountHealth({ onSettings }: { onSettings: (employeeId: string) => void }) {
  const [report, setReport] = useState<(Omit<HealthReport, "rows"> & { rows: Row[] }) | null>(null);
  const [version, setVersion] = useState(0);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState("all");

  useEffect(() => {
    let current = true;
    loadAccountHealth().then(result => {
      if (!current) return;
      if (result.ok) setReport(result.report);
      else setError(result.message);
    }).catch(() => {
      if (current) setError("Could not load account health. Please retry.");
    });
    return () => { current = false; };
  }, [version]);

  function refresh(status = "") {
    setMessage(status);
    setError("");
    setReport(null);
    setVersion(v => v + 1);
  }

  async function confirmRepair(confirmation: string) {
    if (!pending?.login.action || busy) return;
    setBusy(true);
    try {
      const target = { revision: pending.row.revision, profileId: pending.login.id };
      const result = pending.login.action === "delete"
        ? await deleteArchivedLogin({ ...target, confirmation })
        : await repairAccountHealth({ ...target, action: pending.login.action });
      if (result.ok) refresh(result.message);
      else setError(result.message);
    } catch {
      setError("Unable to confirm the result. Refresh the report before retrying.");
    } finally {
      setPending(null);
      setBusy(false);
    }
  }

  const query = search.trim().toLowerCase();
  const rows = report?.rows.filter(row =>
    (filter === "all" || row.issues.some(issue => issue === filter)) &&
    (!query || [row.area, row.employee?.name, row.employee?.email,
      ...row.accounts.flatMap(a => [a.name, a.email])].join(" ").toLowerCase().includes(query))
  ) ?? [];

  return (
    <section aria-label="Account health" className="account-health">
      <div className="personnel-directory-heading">
        <div>
          <h2 className="personnel-directory-heading__title">Account health</h2>
          {report ? (
            <p className="personnel-directory-heading__subtitle">
              {report.scope} &middot; {report.linked} of {report.employees} employees linked
              {" "}&middot; {report.accounts} total logins
            </p>
          ) : null}
        </div>
        <Button size="sm" onClick={() => refresh()} disabled={busy || (!report && !error)}>
          {error ? "Retry" : "Refresh"}
        </Button>
      </div>
      {error ? <p role="alert">{error}</p> : null}
      {message && !error ? <p role="status">{message}</p> : null}
      {!report && !error ? <p role="status">Checking accounts and employee records...</p> : null}
      {report ? (
        <>
          <div className="account-health__filters">
            <TextInput type="search" label="Search" placeholder="Name, email or business area"
              value={search} onChange={event => setSearch(event.target.value)} />
            <Select label="Account status" value={filter} onChange={event => setFilter(event.target.value)}>
              <option value="all">All findings ({report.rows.length})</option>
              {Object.entries(categories).map(([key, label]) => (
                <option key={key} value={key}>
                  {label} ({report.rows.filter(r => r.issues.some(i => i === key)).length})
                </option>
              ))}
            </Select>
            <span className="personnel-directory-heading__count" role="status">
              {rows.length} {rows.length === 1 ? "result" : "results"}
            </span>
          </div>
          {rows.length === 0 ? (
            <div className="empty-state">
              <strong>{report.rows.length ? "No matching findings." : "No account issues found."}</strong>
              {report.rows.length ? (
                <Button size="sm" onClick={() => { setSearch(""); setFilter("all"); }}>Clear filters</Button>
              ) : null}
            </div>
          ) : (
            <ul className="account-health__list">
              {rows.map(row => (
                <li className="account-health__row" key={row.id}>
                  <div className="account-health__finding">
                    <div className="account-health__badges">
                      {row.issues.map(issue => (
                        <Badge key={issue} tone={issue === "identity" || issue === "duplicate" ? "conflict" :
                          issue === "missing" || issue === "standalone" ? "neutral" : "warning"}>
                          {categories[issue]}
                        </Badge>
                      ))}
                    </div>
                    <span>{row.note}</span>
                  </div>
                  <div className="account-health__person">
                    <small>Employee{row.area && <> &middot; {row.area}</>}</small>
                    {row.employee ? (
                      <>
                        <strong>{row.employee.name}</strong>
                        <span>{row.employee.email || "No email"}</span>
                        <span>Home shift: {row.employee.shift}</span>
                      </>
                    ) : <span>{row.issues.includes("unlinked") || row.issues.includes("standalone")
                      ? "Not linked" : "Unavailable"}</span>}
                  </div>
                  <div className="account-health__accounts">
                    {row.accounts.map(login => (
                      <div className="account-health__login" key={login.id}>
                        <div className="account-health__person">
                          <small>Login &middot; {ROLE_LABELS[login.role]}</small>
                          <strong>{login.name || "No display name"}</strong>
                          <span>{login.email}</span>
                        </div>
                        {login.action ? (
                          <Button size="sm" disabled={busy || !!error}
                            variant={login.action === "delete" ? "destructive" : "secondary"}
                            aria-label={actionLabels[login.action] + " for " + login.email}
                            onClick={() => { setMessage(""); setPending({ row, login }); }}>
                            {actionLabels[login.action]}
                          </Button>
                        ) : null}
                      </div>
                    ))}
                    {row.employee && row.issues.length === 1 && row.issues[0] === "missing" ? (
                      <div className="account-health__login">
                        <span>No login linked</span>
                        <Button size="sm" onClick={() => row.employee && onSettings(row.employee.id)}>
                          Employee settings
                        </Button>
                      </div>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}
      {pending ? (
        <Confirmation pending={pending} busy={busy} onClose={() => setPending(null)}
          onConfirm={confirmRepair} />
      ) : null}
    </section>
  );
}
