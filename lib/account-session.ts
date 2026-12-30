import "server-only";

import { getSupabaseAdminClient, getSupabaseServerClient } from "@/lib/supabase";
import type { AppSession } from "@/lib/types";
import { resolveSessionSchedule, type SessionProfile } from "@/lib/session-schedule";

export async function verifyPassword(email: string, password: string) {
  const client = getSupabaseServerClient();
  if (!client) return { ok: false, reason: "auth-unavailable" } as const;

  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error || !data.user?.email_confirmed_at || !data.session) {
    return {
      ok: false,
      reason: error?.status === 429 ? "rate-limited" :
        error && (!error.status || error.status >= 500) ? "auth-unavailable" : "invalid-credentials",
    } as const;
  }
  return { ok: true, user: data.user, session: data.session } as const;
}

/** Resolve access from the profile linked to the verified auth ID, never from the device. */
export async function loadAccountSession(userId: string, { includeNames = true } = {}) {
  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false as const,
      reason: "auth-unavailable" as const,
    };
  }

  return readSessionProfile(supabase, userId, includeNames);
}

// Resolve the roster and its shift in the same request as the login. Left joins
// keep standalone administrators and employees awaiting a shift signed in.
export async function readSessionProfile(
  supabase: NonNullable<ReturnType<typeof getSupabaseAdminClient>>,
  userId: string,
  includeNames: boolean,
) {
  const names = includeNames
    ? ",company:companies!company_id(name),site:sites!site_id(name,company_id),area:business_areas!business_area_id(name,site_id)"
    : "";
  const { data: profile, error } = await supabase
    .from("profiles")
    .select(`
      id,email,display_name,role,employee_id,company_id,site_id,business_area_id,
      employee:employees!employee_id(
        id,is_active,schedule_id,company_id,site_id,business_area_id,
        shift:schedules!schedule_id(id,name,company_id,site_id,business_area_id)
      )${names}
    `)
    .eq("id", userId)
    .maybeSingle<SessionProfile>();

  if (error) return { ok: false, reason: "auth-unavailable" } as const;
  const home = profile && resolveSessionSchedule(profile);
  if (!profile || profile.id !== userId || !home || !profile.company_id || !profile.site_id || !profile.business_area_id ||
      !["admin", "leader", "worker"].includes(profile.role) ||
      (includeNames && (!profile.company || profile.site?.company_id !== profile.company_id ||
        profile.area?.site_id !== profile.site_id))) {
    return { ok: false, reason: "profile-missing" } as const;
  }

  const session: AppSession = {
    profileId: profile.id,
    email: profile.email,
    role: profile.role,
    displayName: profile.display_name || profile.email.split("@")[0] || "User",
    scheduleId: home.id,
    employeeId: profile.employee_id,
    scheduleName: includeNames ? home.name : null,
    companyId: profile.company_id,
    siteId: profile.site_id,
    businessAreaId: profile.business_area_id,
    companyName: profile.company?.name ?? profile.company_id,
    siteName: profile.site?.name ?? profile.site_id,
    businessAreaName: profile.area?.name ?? profile.business_area_id,
    activeSiteId: profile.role === "admin" ? null : profile.site_id,
    activeBusinessAreaId: profile.role === "admin" ? null : profile.business_area_id,
  };
  return { ok: true, session } as const;
}
