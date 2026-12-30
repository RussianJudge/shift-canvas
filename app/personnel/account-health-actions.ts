"use server";

import { createHash } from "node:crypto";
import { revalidatePath } from "next/cache";
import { getAppSession } from "@/lib/auth";
import { fetchAllRows } from "@/lib/data";
import { getSupabaseAdminClient } from "@/lib/supabase";
import { buildHealthReport, type HealthAction, type HealthEmployee, type HealthProfile } from "@/lib/account-health";

type NamedRow = { id: string; name: string };

async function readHealth() {
  const session = await getAppSession();
  const db = getSupabaseAdminClient();
  if (!db || session?.role !== "admin" || !session.companyId) return null;
  const company = session.companyId;
  const scope = "company_id,site_id,business_area_id";
  const employeeFields = `id,first_name,last_name,email,schedule_id,is_active,${scope}`;
  const readEmployees = async () => {
    const result = await fetchAllRows<HealthEmployee>(db.from("employees")
      .select(`${employeeFields},offboarded_at`).eq("company_id", company).order("id"));
    // A pre-migration report is still usable but can never offer deletion.
    if (result.error?.code !== "42703") return result;
    return fetchAllRows<HealthEmployee>(db.from("employees")
      .select(employeeFields).eq("company_id", company).order("id"));
  };
  const [employees, profiles, schedules, sites, areas] = await Promise.all([
    readEmployees(),
    fetchAllRows<HealthProfile>(db.from("profiles")
      .select(`id,display_name,email,role,employee_id,updated_at,${scope}`)
      .eq("company_id", company).order("id")),
    fetchAllRows<NamedRow>(db.from("schedules").select("id,name").eq("company_id", company).order("id")),
    fetchAllRows<NamedRow>(db.from("sites").select("id,name").eq("company_id", company).order("id")),
    fetchAllRows<NamedRow>(db.from("business_areas").select("id,name,sites!site_id!inner(company_id)")
      .eq("sites.company_id", company).order("id")),
  ]);
  if ([employees, profiles, schedules, sites, areas].some(result => result.error)) {
    throw new Error("Incomplete account health report.");
  }
  // Require the acting admin to still exist in the report's company.
  const actor = profiles.data.find(p => p.id === session.profileId && p.email === session.email);
  if (actor?.role !== "admin") return null;
  if (actor.employee_id && !employees.data.some(e => e.id === actor.employee_id && e.is_active &&
    e.site_id === actor.site_id && e.business_area_id === actor.business_area_id)) return null;
  const report = buildHealthReport(session, {
    employees: employees.data, profiles: profiles.data, schedules: schedules.data,
    sites: sites.data, areas: areas.data,
  });
  const people = new Map(employees.data.map(e => [e.id, e]));
  const logins = new Map(profiles.data.map(p => [p.id, p]));
  const rows = report.rows.map(row => {
    const revision = createHash("sha256").update(JSON.stringify([
      actor.id, session.activeSiteId, session.activeBusinessAreaId,
      row, row.employee && people.get(row.employee.id), row.accounts.map(p => logins.get(p.id)),
    ])).digest("hex");
    return { ...row, revision };
  });
  return { db, actor, people, logins, report: { ...report, rows } };
}

export async function loadAccountHealth() {
  try {
    const result = await readHealth();
    return result ? { ok: true, report: result.report } as const :
      { ok: false, message: "Account health requires an active administrator account." } as const;
  } catch {
    return { ok: false, message: "Could not load the full account report. Please retry." } as const;
  }
}

export async function repairAccountHealth(input: {
  revision: string;
  profileId: string;
  action: Exclude<HealthAction, "delete">;
}) {
  const stale = { ok: false, message: "The account or roster changed. Refresh the report and review it again." };
  if (input.action !== "link" && input.action !== "unlink") return stale;
  try {
    const result = await readHealth();
    if (!result) return { ok: false, message: "Only an administrator can repair accounts." };
    const { report, db, actor, logins, people } = result;
    const row = report.rows.find(r => r.revision === input.revision);
    const selected = row?.accounts.find(a => a.id === input.profileId);
    if (!row?.employee || !selected?.action || selected.action !== input.action) return stale;
    const employee = people.get(row.employee.id);
    const profile = logins.get(selected.id);
    if (!employee || !profile) return stale;

    // Verify the login receiving access, not just the editable Personnel email.
    if (input.action === "link") {
      const { data, error } = await db.auth.admin.getUserById(profile.id);
      if (error || data.user?.id !== profile.id || !data.user.email_confirmed_at ||
        data.user.email?.trim().toLowerCase() !== profile.email.trim().toLowerCase()) {
        return { ok: false, message: "This login's email could not be verified. No account was linked." };
      }
    }
    const { data, error } = await db.rpc("repair_account_health_v1", {
      p_actor: actor.id, p_action: input.action, p_profile: profile.id,
      p_employee: employee.id, p_home: employee.schedule_id, p_email: employee.email,
      p_first: employee.first_name, p_last: employee.last_name,
      p_area: employee.business_area_id, p_site: employee.site_id, p_company: employee.company_id,
      p_versions: Object.fromEntries(row.accounts.map(p => [p.id, logins.get(p.id)?.updated_at])),
    });
    if (error) return { ok: false, message: error.code === "PGRST202"
      ? "Account repairs require the Account Health database migration. The report is still available."
      : "Could not complete the repair. Refresh and check the account before retrying." };
    if (data !== true) return stale;
    revalidatePath("/personnel");
    const message = { link: "Account linked.", unlink: "Extra login detached." };
    return { ok: true, message: message[input.action] };
  } catch {
    return { ok: false, message: "Unable to confirm the result. Refresh the report before retrying." };
  }
}

/** Permanent deletion is never part of archiving an employee or an account repair. */
export async function deleteArchivedLogin(input: {
  revision: string;
  profileId: string;
  confirmation: string;
}) {
  const stale = { ok: false, message: "Check the email and refresh Account health before retrying." };
  try {
    const result = await readHealth();
    if (!result) return { ok: false, message: "Only admins can delete archived logins." };
    const { report, db, actor, logins, people } = result;
    const row = report.rows.find(r => r.revision === input.revision);
    const profile = logins.get(input.profileId);
    const employee = row?.employee && people.get(row.employee.id);
    if (!row || !profile || !employee || employee.is_active || !employee.offboarded_at ||
        profile.id === actor.id || profile.employee_id !== employee.id ||
        !row.accounts.some(a => a.id === profile.id && a.action === "delete") ||
        !profile.email || input.confirmation.trim().toLowerCase() !== profile.email.toLowerCase()) return stale;

    const { data, error } = await db.auth.admin.getUserById(profile.id);
    if (error || data.user?.id !== profile.id || !data.user.banned_until ||
        !(Date.parse(data.user.banned_until) > Date.now()) ||
        data.user.email?.toLowerCase() !== profile.email.toLowerCase()) return stale;

    const deleted = await db.auth.admin.deleteUser(profile.id);
    if (deleted.error) return { ok: false, message: "Could not delete the login. It remains disabled." };
    revalidatePath("/personnel");
    return { ok: true, message: "Login permanently deleted. Employee history retained." };
  } catch {
    return { ok: false, message: "Could not confirm deletion. Refresh Account health before retrying." };
  }
}
