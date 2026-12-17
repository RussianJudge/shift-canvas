import "server-only";

import { getSupabaseAdminClient, getSupabaseServerClient } from "@/lib/supabase";
import type { AppSession } from "@/lib/types";

type ProfileRow = {
  email: string;
  display_name: string;
  role: "admin" | "leader" | "worker";
  schedule_id: string | null;
  employee_id: string | null;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type ScheduleRow = {
  id: string;
  name: string;
};

type NamedScopeRow = {
  id: string;
  name: string;
};

export async function verifyPassword(email: string, password: string) {
  const client = getSupabaseServerClient();
  if (!client) return { ok: false, reason: "auth-unavailable" } as const;

  const { data, error } = await client.auth.signInWithPassword({ email, password });
  if (error || !data.user || !data.session) {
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

  const profileResult = await supabase
    .from("profiles")
    .select("email, display_name, role, schedule_id, employee_id, company_id, site_id, business_area_id")
    .eq("id", userId)
    .maybeSingle();

  if (profileResult.error) {
    return {
      ok: false as const,
      reason: "auth-unavailable" as const,
    };
  }

  const profile = profileResult.data as ProfileRow | null;

  if (!profile || !profile.company_id || !profile.site_id || !profile.business_area_id ||
      !["admin", "leader", "worker"].includes(profile.role)) {
    return {
      ok: false as const,
      reason: "profile-missing" as const,
    };
  }

  let scheduleName: string | null = null;
  let companyName = profile.company_id;
  let siteName = profile.site_id;
  let businessAreaName = profile.business_area_id;
  const session: AppSession = {
    email: profile.email,
    role: profile.role,
    displayName: profile.display_name || profile.email.split("@")[0] || "User",
    scheduleId: profile.schedule_id,
    employeeId: profile.employee_id,
    scheduleName,
    companyId: profile.company_id,
    siteId: profile.site_id,
    businessAreaId: profile.business_area_id,
    companyName,
    siteName,
    businessAreaName,
    activeSiteId: profile.role === "admin" ? null : profile.site_id,
    activeBusinessAreaId: profile.role === "admin" ? null : profile.business_area_id,
  };

  // The mobile roster supplies its own team name and needs no workspace chrome.
  if (!includeNames) return { ok: true, session } as const;

  const [scheduleResult, companyResult, siteResult, businessAreaResult] = await Promise.all([
    profile.schedule_id
      ? supabase
          .from("schedules")
          .select("id, name")
          .eq("id", profile.schedule_id)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    supabase
      .from("companies")
      .select("id, name")
      .eq("id", profile.company_id)
      .maybeSingle(),
    supabase
      .from("sites")
      .select("id, name")
      .eq("id", profile.site_id)
      .maybeSingle(),
    supabase
      .from("business_areas")
      .select("id, name")
      .eq("id", profile.business_area_id)
      .maybeSingle(),
  ]);

  if (!scheduleResult.error) {
    scheduleName = (scheduleResult.data as ScheduleRow | null)?.name ?? null;
  }

  if (!companyResult.error) {
    companyName = (companyResult.data as NamedScopeRow | null)?.name ?? companyName;
  }

  if (!siteResult.error) {
    siteName = (siteResult.data as NamedScopeRow | null)?.name ?? siteName;
  }

  if (!businessAreaResult.error) {
    businessAreaName = (businessAreaResult.data as NamedScopeRow | null)?.name ?? businessAreaName;
  }

  session.scheduleName = scheduleName;
  session.companyName = companyName;
  session.siteName = siteName;
  session.businessAreaName = businessAreaName;

  return { ok: true, session } as const;
}
