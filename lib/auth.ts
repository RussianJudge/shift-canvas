import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { readSessionProfile } from "@/lib/account-session";
import { measureLoader } from "@/lib/server-performance";
import { getSupabaseAdminClient } from "@/lib/supabase";
import type { AppRole, AppSession } from "@/lib/types";

/**
 * Lightweight signed-cookie session layer for the app.
 *
 * The product does not yet use a full hosted auth session in the UI, so we
 * persist the already-resolved application profile (role, linked schedule, and
 * worker id) inside an HMAC-signed cookie. Server pages and actions can then
 * read one object and make authorization decisions without repeating profile
 * lookups on every request.
 */
const SESSION_COOKIE = "shift-canvas-session";
const SESSION_DURATION_SECONDS = 60 * 60 * 24 * 14;
const SESSION_SECRET =
  process.env.SHIFT_CANVAS_SESSION_SECRET ??
  process.env.SUPABASE_SERVICE_ROLE_KEY ??
  "shift-canvas-local-session-secret";

type SessionEnvelope = {
  version: 3;
  payload: AppSession;
};

type WorkspaceSessionRow = {
  email: string;
  display_name: string;
  role: AppRole;
  schedule_id: string | null;
  employee_id: string | null;
  company_id: string;
  site_id: string;
  business_area_id: string;
  schedule_name: string | null;
  company_name: string;
  site_name: string;
  business_area_name: string;
};

/** Produces the signature used to detect tampering on the stored session cookie. */
function sign(value: string) {
  return createHmac("sha256", SESSION_SECRET).update(value).digest("base64url");
}

/** Serializes and signs the complete app session payload for cookie storage. */
function encodeSession(session: AppSession) {
  const payload = Buffer.from(
    JSON.stringify({
      version: 3,
      payload: session,
    } satisfies SessionEnvelope),
  ).toString("base64url");

  return `${payload}.${sign(payload)}`;
}

/** Verifies the HMAC signature and returns a trusted session payload. */
function decodeSession(value: string | undefined): AppSession | null {
  if (!value) {
    return null;
  }

  const [payload, signature] = value.split(".");

  if (!payload || !signature) {
    return null;
  }

  const expectedSignature = sign(payload);
  const isValid =
    signature.length === expectedSignature.length &&
    timingSafeEqual(Buffer.from(signature), Buffer.from(expectedSignature));

  if (!isValid) {
    return null;
  }

  try {
    const decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as SessionEnvelope;

    if (decoded.version !== 3) {
      return null;
    }

    const session = decoded.payload;

    if (
      !session ||
      typeof session.profileId !== "string" || !session.profileId ||
      typeof session.email !== "string" ||
      typeof session.role !== "string" ||
      typeof session.displayName !== "string" ||
      typeof session.companyId !== "string" ||
      typeof session.siteId !== "string" ||
      typeof session.businessAreaId !== "string" ||
      typeof session.companyName !== "string" ||
      typeof session.siteName !== "string" ||
      typeof session.businessAreaName !== "string"
    ) {
      return null;
    }

    if (
      ("activeSiteId" in session && session.activeSiteId !== null && typeof session.activeSiteId !== "string") ||
      ("activeBusinessAreaId" in session &&
        session.activeBusinessAreaId !== null &&
        typeof session.activeBusinessAreaId !== "string")
    ) {
      return null;
    }

    return session;
  } catch {
    return null;
  }
}

/** Share a verified, refreshed session only within the current request. */
export const getAppSession = cache(() => measureLoader("session", undefined, readAppSession));

async function readAppSession() {
  const cookieStore = await cookies();
  const cookieSession = decodeSession(cookieStore.get(SESSION_COOKIE)?.value);

  if (!cookieSession?.profileId) {
    return null;
  }

  const supabase = getSupabaseAdminClient();
  const useSessionRpc = process.env.SCHWIFTY_SESSION_RPC === "1";

  if (!supabase) {
    throw new Error("Workspace session lookup is not configured.");
  }

  // Rollback is explicit. An unavailable RPC is not a deleted account, and a
  // signed but stale cookie cannot stand in for the database's scope checks.
  if (useSessionRpc) {
    const { data, error } = await supabase.rpc("get_workspace_session_v2", {
      p_profile: cookieSession.profileId,
      p_email: cookieSession.email,
      p_active_site_id: cookieSession.activeSiteId ?? null,
      p_active_business_area_id: cookieSession.activeBusinessAreaId ?? null,
    }).maybeSingle<WorkspaceSessionRow>();

    // While the new RPC rolls out, use only the ID-bound reader, never email alone.
    if (error?.code === "PGRST202") return refreshById(cookieSession, cookieSession.profileId, supabase);
    if (error) throw new Error("Could not refresh the workspace session.");
    if (!data || (data.role !== "admin" && !data.employee_id)) return null;
    return withViewingContext(cookieSession, {
      profileId: cookieSession.profileId,
      email: data.email,
      role: data.role,
      displayName: data.display_name || data.email.split("@")[0] || cookieSession.displayName,
      // Older RPC deployments can still return a profile-only shift until the migration runs.
      scheduleId: data.employee_id ? data.schedule_id : null,
      employeeId: data.employee_id,
      scheduleName: data.employee_id ? data.schedule_name : null,
      companyId: data.company_id,
      siteId: data.site_id,
      businessAreaId: data.business_area_id,
      companyName: data.company_name,
      siteName: data.site_name,
      businessAreaName: data.business_area_name,
    });
  }

  return refreshById(cookieSession, cookieSession.profileId, supabase);
}

async function refreshById(cookieSession: AppSession, id: string, supabase: NonNullable<ReturnType<typeof getSupabaseAdminClient>>) {
  const result = await readSessionProfile(supabase, id, true);
  if (!result.ok) {
    if (result.reason === "auth-unavailable") throw new Error("Could not refresh the workspace session.");
    return null;
  }
  return withViewingContext(cookieSession, result.session);
}

function withViewingContext(cookieSession: AppSession, current: AppSession): AppSession {
  return {
    ...current,
    activeSiteId: current.role === "admin" ? cookieSession.activeSiteId ?? null : current.siteId,
    activeBusinessAreaId: current.role === "admin" ? cookieSession.activeBusinessAreaId ?? null : current.businessAreaId,
  };
}

/** Writes a fresh signed session cookie after sign-in. */
export async function setAppSession(session: AppSession) {
  const cookieStore = await cookies();

  cookieStore.set(SESSION_COOKIE, encodeSession(session), {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_DURATION_SECONDS,
  });
}

/** Clears the session cookie during sign-out. */
export async function clearAppSession() {
  const cookieStore = await cookies();
  cookieStore.delete(SESSION_COOKIE);
}

/**
 * Everyone lands on the schedule, workers included — it is what they open the
 * app to see. `/schedule` admits every role, so this is also safe as the
 * redirect for a page a role cannot reach.
 */
export function getSessionHomePath() {
  return "/schedule";
}

/** Guards a server route and redirects users who are missing or under-scoped. */
export async function requireAppSession(allowedRoles?: AppRole[]) {
  const session = await getAppSession();

  if (!session) {
    redirect("/sign-in");
  }

  if (allowedRoles && !allowedRoles.includes(session.role)) {
    redirect(getSessionHomePath());
  }

  return session;
}

/** Shared role helper for pages/actions that can edit scheduling data. */
export function canManageWorkspace(session: AppSession) {
  return session.role === "admin" || session.role === "leader";
}

/** Shared role helper for admin-only reference data pages. */
export function canManageAdminData(session: AppSession) {
  return session.role === "admin";
}
