import type { ScopedDatabaseRow } from "./action-scope";
import type { AppRole, AppSession } from "./types";

interface Identity extends ScopedDatabaseRow {
  id: string;
}

export interface HealthEmployee extends Identity {
  schedule_id: string | null;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  is_active: boolean;
  offboarded_at?: string | null;
}

export interface HealthProfile extends Identity {
  employee_id: string | null;
  email: string;
  role: AppRole;
  display_name: string;
  updated_at: string;
}

export type HealthAction = "link" | "unlink" | "delete";
export type HealthIssue = "duplicate" | "identity" | "unlinked" | "email" | "missing" | "standalone" | "archived";

export interface HealthRow {
  id: string;
  employee: { id: string; name: string; email: string; shift: string } | null;
  accounts: {
    id: string;
    name: string;
    email: string;
    role: AppRole;
    action: HealthAction | null;
  }[];
  issues: HealthIssue[];
  note: string;
  area: string;
}

export type HealthReport = {
  rows: HealthRow[];
  employees: number;
  linked: number;
  accounts: number;
  scope: string;
};

const normalize = (text?: string | null) => text?.trim().toLowerCase() || "";
const employeeName = (e: HealthEmployee) => [e.first_name, e.last_name].filter(Boolean).join(" ").trim();
const nameKey = (name: string) => normalize(name).replace(/\s+/g, " ");

function group<T>(rows: T[], key: (row: T) => string | null) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    if (!id) continue;
    const list = groups.get(id) ?? [];
    list.push(row);
    groups.set(id, list);
  }
  return groups;
}

export function buildHealthReport(
  session: AppSession,
  data: {
    employees: HealthEmployee[];
    profiles: HealthProfile[];
    schedules: { id: string; name: string }[];
    areas: { id: string; name: string }[];
    sites: { id: string; name: string }[];
  },
): HealthReport {
  if (session.role !== "admin" || !session.companyId) throw new Error("Admin account required.");
  const company = (row: Identity) => row.company_id === session.companyId;
  const visible = (row: Identity) => company(row) &&
    (!session.activeSiteId || row.site_id === session.activeSiteId) &&
    (!session.activeBusinessAreaId || row.business_area_id === session.activeBusinessAreaId);
  const sameArea = (e: Identity, p: Identity) =>
    e.site_id === p.site_id && e.business_area_id === p.business_area_id;

  // Compare across the company to spot conflicts, but never return an identity
  // or a proposed repair from outside the admin's selected viewing context.
  const employees = data.employees.filter(company);
  const profiles = data.profiles.filter(company);
  const roster = employees.filter(e => e.is_active && visible(e));
  const accounts = profiles.filter(visible);
  const byId = new Map(employees.map(e => [e.id, e]));
  const byEmployee = group(profiles, p => p.employee_id);
  const byEmail = group(employees.filter(e => !e.offboarded_at), e => normalize(e.email));
  const byLogin = group(profiles, p => normalize(p.email));
  const byName = group(roster, e => nameKey(employeeName(e)));
  const shifts = new Map(data.schedules.map(s => [s.id, s.name]));
  const areas = new Map(data.areas.map(a => [a.id, a.name]));
  const employee = (e: HealthEmployee) => ({
    id: e.id, name: employeeName(e), email: e.email ?? "",
    shift: e.schedule_id ? shifts.get(e.schedule_id) ?? "Unknown" : "Unassigned",
  });
  const account = (p: HealthProfile, action: HealthAction | null) => ({
    id: p.id, name: p.display_name, email: p.email, role: p.role,
    action: p.id === session.profileId || normalize(p.email) === normalize(session.email) ? null : action,
  });
  const rows: HealthRow[] = [];
  const candidates = new Set<string>();
  const unlinkedNames = group(accounts.filter(p => !p.employee_id), p => nameKey(p.display_name));
  const linkedNames = group(accounts.filter(p => p.employee_id), p => nameKey(p.display_name));

  for (const p of accounts) {
    const linked = p.employee_id && byId.get(p.employee_id);
    if (linked && linked.is_active && visible(linked)) continue;
    if (linked && !linked.is_active && linked.offboarded_at && visible(linked) && sameArea(linked, p)) {
      rows.push({
        id: "profile:" + p.id, area: areas.get(p.business_area_id) ?? "",
        employee: employee(linked), accounts: [account(p, "delete")], issues: ["archived"],
        note: "Employee removed. This login is disabled. Past work is retained.",
      });
      continue;
    }
    const admin = p.role === "admin" && !p.employee_id;
    const matches = byEmail.get(normalize(p.email)) ?? [];
    const match = matches.length === 1 ? matches[0] : null;
    const names = byName.get(nameKey(p.display_name)) ?? [];
    const issues: HealthIssue[] = [p.employee_id ? "identity" : admin ? "standalone" : "unlinked"];
    let candidate: HealthEmployee | null = null;
    let note = "No employee has this login email. Verify the address before linking.";
    if (p.employee_id) {
      note = "The linked employee is inactive, missing or outside this view.";
    } else if (admin) {
      note = "Administrators can have a login without an employee record.";
    } else if (match && !sameArea(match, p)) {
      issues.push("identity");
      note = "Email matches another site or business area. Confirm the correct workspace.";
    } else if (matches.length > 1 || (byLogin.get(normalize(p.email))?.length ?? 0) > 1) {
      issues.push("identity");
      note = "Multiple records share this email. Verify ownership.";
    } else if (match && (!match.is_active || byEmployee.has(match.id))) {
      issues.push("identity");
      note = "Email matches an inactive or already linked employee.";
    } else if (linkedNames.has(nameKey(p.display_name))) {
      issues.push("identity");
      note = "Another login with this display name is already linked. Verify ownership.";
    } else if (match && nameKey(employeeName(match)) && nameKey(employeeName(match)) === nameKey(p.display_name)) {
      candidate = match;
      candidates.add(match.id);
      issues.push("missing");
      note = "Name and email match in this area. Confirm ownership before linking.";
    } else if (match || names.length) {
      issues.push("identity");
      note = match ? "Email matches but names differ. Verify ownership." :
        names.some(e => byEmployee.has(e.id)) ? "This name matches an employee with another login." :
        "A name matches but the emails differ. Verify ownership.";
    }
    rows.push({
      id: "profile:" + p.id, area: areas.get(p.business_area_id) ?? "",
      employee: candidate ? employee(candidate) : null, accounts: [account(p, candidate ? "link" : null)],
      issues, note,
    });
  }

  for (const e of roster) {
    if (candidates.has(e.id)) continue;
    const all = byEmployee.get(e.id) ?? [];
    const links = all.filter(visible);
    const issues: HealthIssue[] = [];
    let note = "";
    const conflict = all.some(p => !sameArea(e, p));
    if (all.length > 1) issues.push("duplicate");
    if (conflict) {
      issues.push("identity");
      note = "A linked login belongs to a different site or business area.";
    } else if (!all.length) {
      issues.push("missing");
      const existing = byLogin.has(normalize(e.email));
      if (existing) issues.push("identity");
      note = existing ? "An account already uses this email. Check its workspace and link." :
        "No linked login. Open employee settings to review the email or send an invitation.";
    } else {
      if (links.some(p => !normalize(e.email) || normalize(p.email) !== normalize(e.email))) issues.push("email");
      const name = nameKey(employeeName(e));
      if (links.some(p => unlinkedNames.has(nameKey(p.display_name)) ||
        (nameKey(p.display_name) !== name && (unlinkedNames.has(name) || byName.has(nameKey(p.display_name)))))) {
        issues.push("identity");
        note = "Another record matches one of these names. Verify who owns this login.";
      } else if (links.length > 1) {
        note = "Confirm which login to keep. An email match alone does not prove ownership.";
      } else if (issues.includes("email")) {
        note = "Login and Personnel emails differ. Check both addresses with the employee.";
      }
    }
    if (!issues.length) continue;
    const canDetach = links.length > 1 && links.every(p => p.role === "worker") && !issues.includes("identity");
    rows.push({
      id: "employee:" + e.id, area: areas.get(e.business_area_id) ?? "",
      employee: employee(e), accounts: links.map(p => account(p, canDetach ? "unlink" : null)),
      issues, note,
    });
  }
  const order: HealthIssue[] = ["identity", "duplicate", "unlinked", "email", "missing", "standalone", "archived"];
  const priority = (row: HealthRow) => order.findIndex(issue => row.issues.includes(issue));
  const title = (row: HealthRow) => row.employee?.name || row.accounts[0]?.name || "";
  rows.sort((a, b) => priority(a) - priority(b) || title(a).localeCompare(title(b)));
  return {
    rows, employees: roster.length, linked: roster.filter(e => byEmployee.get(e.id)?.some(visible)).length,
    accounts: accounts.length,
    scope: session.activeBusinessAreaId ? areas.get(session.activeBusinessAreaId) ?? "Selected area" :
      session.activeSiteId ? data.sites.find(site => site.id === session.activeSiteId)?.name ?? "Selected site" :
      session.companyName,
  };
}
