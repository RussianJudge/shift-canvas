"use server";

import { randomUUID } from "node:crypto";
import { findActiveInvite, invitationToken, inviteHash, invitePath, validToken } from "@/lib/account-invites";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { cookies, headers } from "next/headers";

import { loadAccountSession, verifyPassword } from "@/lib/account-session";
import { canAccessScope } from "@/lib/action-scope";
import { clearAppSession, getAppSession, getSessionHomePath, setAppSession } from "@/lib/auth";
import { buildCreateAccountInviteUrl, sendAccountInviteEmail } from "@/lib/email";
import { formatEmployeeDisplayName } from "@/lib/employee-names";
import {
  SCHEDULE_SCOPE_COOKIE,
  parseScheduleScope,
  type ScheduleScope,
} from "@/lib/schedule-scope";
import { ROLE_LABELS } from "@/lib/types";
import type { AppRole } from "@/lib/types";

/** A year: the view someone picks should still be there next season. */
const SCHEDULE_SCOPE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;
import { getSupabaseAdminClient, getSupabaseServerClient } from "@/lib/supabase";

/**
 * Server actions for the Supabase-backed sign-in flow.
 *
 * Supabase Auth verifies that the visitor owns the email/password pair. The app
 * then loads `public.profiles` for authorization details like role, linked
 * employee, company, site, and business area before writing the signed app
 * cookie handled by `lib/auth.ts`.
 */
type AuthenticatedUser = {
  id: string;
  email?: string | null;
};

type InviteEmployeeRow = {
  id: string;
  is_active: boolean;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  schedule_id: string | null;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

type ExistingProfileRow = {
  id: string;
  display_name: string | null;
  employee_id: string | null;
  role: AppRole;
  company_id: string;
  site_id: string;
  business_area_id: string;
};

function isValidEmail(value: string) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
}

/** Builds the public URL Supabase should send users back to after auth emails. */
async function getAuthRedirectOrigin() {
  const configuredSiteUrl = process.env.NEXT_PUBLIC_SITE_URL?.trim().replace(/\/+$/, "");

  if (configuredSiteUrl) {
    return configuredSiteUrl;
  }

  const headerStore = await headers();
  const forwardedProto = headerStore.get("x-forwarded-proto");
  const forwardedHost = headerStore.get("x-forwarded-host");
  const host = headerStore.get("host");
  const requestOrigin = headerStore.get("origin");

  if (requestOrigin) {
    return requestOrigin.replace(/\/+$/, "");
  }

  if (forwardedHost || host) {
    const resolvedHost = forwardedHost ?? host ?? "";
    const resolvedProtocol =
      forwardedProto ?? (resolvedHost.includes("localhost") || resolvedHost.startsWith("127.0.0.1") ? "http" : "https");

    return `${resolvedProtocol}://${resolvedHost}`.replace(/\/+$/, "");
  }

  if (process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL}`;
  }

  return "http://localhost:3000";
}

/**
 * Loads the app-specific profile context for an authenticated Supabase user and
 * converts it into the signed workspace session used across the app.
 *
 * Keeping this logic centralized prevents signup and normal sign-in from
 * drifting into slightly different session/bootstrap behavior.
 */
async function establishAppSessionForUser(user: AuthenticatedUser) {
  const result = await loadAccountSession(user.id);
  if (result.ok) await setAppSession(result.session);
  return result;
}

/**
 * Signs a user in with Supabase Auth, then loads app-specific authorization
 * details from `public.profiles`.
 *
 * This two-step design keeps authentication and authorization separate:
 * Supabase confirms the password, while `profiles` decides what workspace data
 * the authenticated person is allowed to see.
 */
export async function signIn(formData: FormData) {
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const password = String(formData.get("password") ?? "");

  if (!email) {
    redirect("/sign-in?error=missing-email");
  }

  if (!password) {
    redirect("/sign-in?error=missing-password");
  }

  const authResult = await verifyPassword(email, password);
  if (!authResult.ok) {
    redirect(authResult.reason === "invalid-credentials" ? "/sign-in?error=invalid-credentials" : "/sign-in?error=auth-unavailable");
  }

  const sessionResult = await establishAppSessionForUser(authResult.user);

  if (!sessionResult.ok) {
    redirect(
      sessionResult.reason === "profile-missing"
        ? "/sign-in?error=profile-missing"
        : "/sign-in?error=auth-unavailable",
    );
  }

  redirect(getSessionHomePath());
}

/** A copied link only allows another verification email to the invited address. */
export async function requestInviteVerification(formData: FormData) {
  const token = formData.get("inviteToken");
  if (!validToken(token)) redirect("/sign-in?error=invite-invalid");
  const result = await findActiveInvite(token);
  if (!result.invite) redirect("/sign-in?error=" + result.error);
  const invite = result.invite;
  const db = getSupabaseAdminClient();
  if (!db) redirect("/sign-in?error=auth-unavailable");

  const now = Date.now();
  if (invite.verification_sends >= 5 || (invite.verification_sent_at &&
    Date.parse(invite.verification_sent_at) > now - 60_000)) {
    redirect(invitePath(token, undefined, "invite-limited"));
  }
  const verification = invitationToken();
  const { data, error } = await db.from("account_invites").update({
    verification_hash: inviteHash(verification),
    verification_sends: invite.verification_sends + 1,
    verification_sent_at: new Date(now).toISOString(),
    signup_user_id: null,
  }).eq("id", invite.id).eq("verification_sends", invite.verification_sends)
    .is("used_at", null).gt("expires_at", new Date(now).toISOString()).select("id").maybeSingle();
  if (error || !data) redirect("/sign-in?error=invite-invalid");
  try {
    await sendAccountInviteEmail({
      to: invite.email, firstName: invite.first_name, lastName: invite.last_name,
      role: invite.role, inviteToken: token, verification,
    });
  } catch {
    redirect(invitePath(token, undefined, "invite-send-failed"));
  }
  redirect("/sign-in?notice=invite-sent");
}

export async function signUp(formData: FormData) {
  const token = formData.get("inviteToken");
  const verification = formData.get("verification");
  if (!validToken(token) || !validToken(verification)) redirect("/sign-in?error=invite-invalid");
  const result = await findActiveInvite(token, verification);
  if (!result.invite) redirect("/sign-in?error=" + result.error);
  const invite = result.invite;
  const email = String(formData.get("email") ?? "").trim().toLowerCase();
  const password = String(formData.get("password") ?? "");
  const firstName = String(formData.get("firstName") ?? "").trim();
  const lastName = String(formData.get("lastName") ?? "").trim();
  if (!email || email !== invite.email.trim().toLowerCase()) redirect("/sign-in?error=invite-email-mismatch");
  if (!firstName || !lastName) redirect(invitePath(token, verification, "missing-name"));
  if (!password) redirect(invitePath(token, verification, "missing-password"));
  if (password !== formData.get("confirmPassword")) redirect(invitePath(token, verification, "password-mismatch"));

  const db = getSupabaseAdminClient();
  if (!db) redirect("/sign-in?error=auth-unavailable");

  // Only the backend can reserve an Auth ID. The insert trigger consumes that
  // exact reservation and creates the profile in the same transaction as Auth.
  const userId = randomUUID();
  const { data: reserved, error: reservationError } = await db.from("account_invites")
    .update({ signup_user_id: userId }).eq("id", invite.id)
    .eq("email", invite.email).eq("token_hash", inviteHash(token))
    .eq("verification_hash", inviteHash(verification)).is("used_at", null)
    .gt("expires_at", new Date().toISOString()).select("id").maybeSingle();
  if (reservationError || !reserved) redirect("/sign-in?error=invite-invalid");

  const { data, error } = await db.auth.admin.createUser({
    id: userId, email, password, email_confirm: true,
    user_metadata: { first_name: firstName, last_name: lastName, display_name: firstName + " " + lastName },
  });
  if (error || data.user?.id !== userId) {
    if (error?.code === "email_exists" || error?.code === "user_already_exists") {
      redirect("/sign-in?error=account-exists");
    }
    if (error?.code === "weak_password" || error?.message.toLowerCase().includes("password")) {
      redirect(invitePath(token, verification, "weak-password"));
    }
    redirect(invitePath(token, verification, "signup-failed"));
  }

  const auth = await verifyPassword(email, password);
  if (!auth.ok || auth.user.id !== userId) redirect("/sign-in?notice=account-created-sign-in-failed");
  const session = await establishAppSessionForUser(auth.user);
  if (!session.ok) redirect("/sign-in?notice=account-created-pending-access");
  redirect(getSessionHomePath());
}

export async function createAccountInvite(input: {
  email: string;
  firstName: string;
  lastName: string;
  role: AppRole;
  employeeId?: string | null;
}) {
  const session = await getAppSession();

  if (!session || !["admin", "leader"].includes(session.role)) {
    return {
      ok: false,
      message: "Only admins and leaders can create account invites.",
    };
  }

  const normalizedEmail = input.email.trim().toLowerCase();
  const firstName = input.firstName.trim();
  const lastName = input.lastName.trim();
  const employeeId = input.employeeId?.trim() || null;
  const role = input.role;

  if (!normalizedEmail || !isValidEmail(normalizedEmail)) {
    return {
      ok: false,
      message: "Enter a valid invite email address.",
    };
  }

  if (!firstName || !lastName) {
    return {
      ok: false,
      message: "Enter a first and last name for the invite.",
    };
  }

  if (!["admin", "leader", "worker"].includes(role)) {
    return {
      ok: false,
      message: "Choose a valid app role for the invite.",
    };
  }

  if (session.role === "leader" && role !== "worker") {
    return {
      ok: false,
      message: "Leaders can only create worker invites.",
    };
  }

  if (role !== "admin" && !employeeId) {
    return {
      ok: false,
      message: "Leader and worker invites must be linked to an employee record.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Account invites are unavailable.",
    };
  }

  const [existingProfileResult, employeeResult, issuer] = await Promise.all([
    supabase
      .from("profiles")
      .select("id, display_name, employee_id, role, company_id, site_id, business_area_id")
      .eq("email", normalizedEmail)
      .maybeSingle(),
    employeeId
      ? supabase
          .from("employees")
          .select(
            "id, first_name, last_name, email, is_active, schedule_id, company_id, site_id, business_area_id",
          )
          .eq("id", employeeId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    supabase.from("profiles").select("id").eq("email", session.email)
      .eq("company_id", session.companyId).eq("role", session.role).maybeSingle(),
  ]);

  if (existingProfileResult.error || issuer.error || !issuer.data) {
    return {
      ok: false,
      message: "Could not verify whether that email already has an account.",
    };
  }

  const linkedEmployee = employeeResult.data as InviteEmployeeRow | null;

  if (employeeId && (employeeResult.error || !linkedEmployee?.is_active ||
    linkedEmployee.email?.trim().toLowerCase() !== normalizedEmail)) {
    return {
      ok: false,
      message: "Use the saved email address of an active employee for this invite.",
    };
  }

  /**
   * The same boundary every other mutation uses: an admin is bounded by their
   * company, everyone else by their own site and business area.
   *
   * This comparison used to be written out here, without the admin branch, so
   * it measured an admin against the site and business area on their own
   * profile. An admin could read, edit, schedule and delete an employee in
   * another business area but not invite them, and switching the workspace
   * selector did not help, because the check never looked at the active scope.
   */
  if (
    linkedEmployee &&
    !canAccessScope(session, {
      companyId: linkedEmployee.company_id,
      siteId: linkedEmployee.site_id,
      businessAreaId: linkedEmployee.business_area_id,
    })
  ) {
    return {
      ok: false,
      message: "You can only create invites for employees inside your current scope.",
    };
  }

  if (
    session.role === "leader" &&
    linkedEmployee &&
    (!session.scheduleId || linkedEmployee.schedule_id !== session.scheduleId)
  ) {
    return {
      ok: false,
      message: "Leaders can only create invites for employees on their own shift.",
    };
  }

  const scope = linkedEmployee
    ? {
        companyId: linkedEmployee.company_id,
        siteId: linkedEmployee.site_id,
        businessAreaId: linkedEmployee.business_area_id,
      }
    : {
        companyId: session.companyId,
        siteId: session.siteId,
        businessAreaId: session.businessAreaId,
      };

  if (!scope.companyId || !scope.siteId || !scope.businessAreaId) {
    return {
      ok: false,
      message: "Your profile scope is incomplete. Update it before creating invites.",
    };
  }

  const existing = existingProfileResult.data as ExistingProfileRow | null;
  if (existing) {
    if (session.role === "admin" && employeeId && existing.company_id === scope.companyId &&
        existing.site_id === scope.siteId && existing.business_area_id === scope.businessAreaId &&
        !existing.employee_id && existing.role !== "admin") {
      return {
        ok: false,
        message: "That email already has an account. Link it to this employee instead?",
        requiresAccountLink: true,
        existingDisplayName: existing.display_name,
      };
    }
    return { ok: false, message: "That email already has an account. Ask an admin to review Account health." };
  }
  if (employeeId) {
    const linked = await supabase.from("profiles").select("id").eq("employee_id", employeeId).limit(1);
    if (linked.error || linked.data?.length) {
      return { ok: false, message: "Review the existing employee login in Account health before inviting." };
    }
  }

  const displayName = formatEmployeeDisplayName({ firstName, lastName });
  const rawToken = invitationToken();
  const verification = invitationToken();

  const inviteInsert = await supabase.from("account_invites").insert({
    token_hash: inviteHash(rawToken),
    verification_hash: inviteHash(verification),
    verification_sent_at: new Date().toISOString(),
    verification_sends: 1,
    created_by_profile_id: issuer.data.id,
    email: normalizedEmail,
    first_name: firstName,
    last_name: lastName,
    display_name: displayName,
    role,
    company_id: scope.companyId,
    site_id: scope.siteId,
    business_area_id: scope.businessAreaId,
    employee_id: linkedEmployee?.id ?? null,
  });

  if (inviteInsert.error) {
    return {
      ok: false,
      message: "Could not create the account invite. Check the employee and invitation setup.",
    };
  }

  const inviteUrl = buildCreateAccountInviteUrl(rawToken);

  let message: string;

  try {
    await sendAccountInviteEmail({
      to: normalizedEmail,
      firstName,
      lastName,
      invitedByName: session.displayName,
      inviteToken: rawToken,
      verification,
      role,
    });
    message = `Invite created and emailed to ${normalizedEmail}.`;
  } catch {
    message = "Email delivery failed. Share the link so the employee can request a verification email.";
  }

  return {
    ok: true,
    message,
    inviteUrl,
  };
}

export async function linkExistingAccountToEmployee(input: {
  email: string;
  firstName: string;
  lastName: string;
  role: AppRole;
  employeeId: string;
}) {
  const session = await getAppSession();

  if (session?.role !== "admin") {
    return {
      ok: false,
      message: "Only admins can link existing accounts.",
    };
  }

  const normalizedEmail = input.email.trim().toLowerCase();
  const firstName = input.firstName.trim();
  const lastName = input.lastName.trim();
  const employeeId = input.employeeId.trim();
  const role = input.role;

  if (!normalizedEmail || !isValidEmail(normalizedEmail)) {
    return {
      ok: false,
      message: "Enter a valid account email address before linking.",
    };
  }

  if (!employeeId) {
    return {
      ok: false,
      message: "Choose an employee before linking an existing account.",
    };
  }

  if (!["admin", "leader", "worker"].includes(role)) {
    return {
      ok: false,
      message: "Choose a valid app role for the linked account.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Account linking is unavailable.",
    };
  }

  const [existingProfileResult, employeeResult] = await Promise.all([
    supabase
      .from("profiles")
      .select("id, display_name, employee_id, role, company_id, site_id, business_area_id")
      .eq("email", normalizedEmail)
      .maybeSingle(),
    supabase
      .from("employees")
      .select("id, first_name, last_name, email, is_active, schedule_id, company_id, site_id, business_area_id")
      .eq("id", employeeId)
      .maybeSingle(),
  ]);

  if (existingProfileResult.error) {
    return {
      ok: false,
      message: "Could not load the existing account profile.",
    };
  }

  const existingProfile = existingProfileResult.data as ExistingProfileRow | null;

  if (!existingProfile) {
    return {
      ok: false,
      message: "No existing account was found for that email address.",
    };
  }

  const linkedEmployee = employeeResult.data as InviteEmployeeRow | null;

  if (employeeResult.error || !linkedEmployee) {
    return {
      ok: false,
      message: "Could not load the selected employee for account linking.",
    };
  }

  if (
    linkedEmployee.company_id !== session.companyId ||
    existingProfile.company_id !== linkedEmployee.company_id ||
    existingProfile.site_id !== linkedEmployee.site_id ||
    existingProfile.business_area_id !== linkedEmployee.business_area_id ||
    !linkedEmployee.is_active || linkedEmployee.email?.trim().toLowerCase() !== normalizedEmail ||
    existingProfile.employee_id || existingProfile.role === "admin"
  ) {
    return {
      ok: false,
      message: "You can only link accounts to employees inside your current scope.",
    };
  }

  const login = await supabase.auth.admin.getUserById(existingProfile.id);
  if (login.error || !login.data.user?.email_confirmed_at ||
      login.data.user.email?.trim().toLowerCase() !== normalizedEmail) {
    return { ok: false, message: "Could not verify the existing login. Review Account health." };
  }

  const conflictingProfileResult = await supabase
    .from("profiles")
    .select("id")
    .eq("employee_id", linkedEmployee.id)
    .neq("id", existingProfile.id)
    .maybeSingle();

  if (conflictingProfileResult.error) {
    return {
      ok: false,
      message: "Could not verify whether that employee is already linked to another account.",
    };
  }

  if (conflictingProfileResult.data) {
    return {
      ok: false,
      message: "That employee is already linked to a different account.",
    };
  }

  const displayName =
    existingProfile.display_name?.trim() ||
    formatEmployeeDisplayName({ firstName, lastName }) ||
    normalizedEmail.split("@")[0] ||
    "User";

  const profileUpdate = await supabase
    .from("profiles")
    .update({
      email: normalizedEmail,
      display_name: displayName,
      role,
      company_id: linkedEmployee.company_id,
      site_id: linkedEmployee.site_id,
      business_area_id: linkedEmployee.business_area_id,
      employee_id: linkedEmployee.id,
    })
    .eq("id", existingProfile.id).is("employee_id", null).eq("role", existingProfile.role)
    .eq("email", normalizedEmail).select("id").single();

  if (profileUpdate.error) {
    return {
      ok: false,
      message: `Could not link the existing account: ${profileUpdate.error.message}`,
    };
  }

  revalidatePath("/personnel");

  return {
    ok: true,
    message: `Linked ${normalizedEmail} to ${formatEmployeeDisplayName({
      firstName: linkedEmployee.first_name ?? firstName,
      lastName: linkedEmployee.last_name ?? lastName,
    })}.`,
  };
}

/**
 * Remembers whether the Schedule page opens on My schedule or the crew.
 *
 * A cookie rather than a column: it is read while the page renders, so the
 * first paint is already the right view, and there is no profile field for it.
 * The trade is that it follows the browser rather than the account. The caller
 * keeps the previous value on screen if this fails, so a rejected write leaves
 * the toggle where it was instead of silently reverting on the next visit.
 */
export async function saveScheduleScope(scope: ScheduleScope) {
  const session = await getAppSession();

  if (!session) {
    return { ok: false, message: "Sign in to save your schedule view." };
  }

  if (!parseScheduleScope(scope)) {
    return { ok: false, message: "That is not a schedule view." };
  }

  const cookieStore = await cookies();

  cookieStore.set(SCHEDULE_SCOPE_COOKIE, scope, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SCHEDULE_SCOPE_MAX_AGE_SECONDS,
  });

  return { ok: true, message: "" };
}

/**
 * Changes the app role on an account already linked to an employee.
 *
 * Admin only, and deliberately narrower than the surrounding actions: granting
 * a role is how someone gains access to everything, so a leader cannot use this
 * to promote anyone, themselves included. An admin cannot change their own role
 * either — the only way to lose the last admin is to demote yourself, and the
 * session that did it would be the one to discover the lockout.
 */
export async function updateAccountRole(input: { employeeId: string; role: AppRole }) {
  const session = await getAppSession();

  if (!session || session.role !== "admin") {
    return {
      ok: false,
      message: "Only admins can change an account role.",
    };
  }

  if (!["admin", "leader", "worker"].includes(input.role)) {
    return {
      ok: false,
      message: "Choose a valid account role.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet, so account roles cannot be changed.",
    };
  }

  const profileResult = await supabase
    .from("profiles")
    .select("id, email, role, company_id, site_id, business_area_id")
    .eq("employee_id", input.employeeId.trim())
    .maybeSingle();

  if (profileResult.error) {
    return {
      ok: false,
      message: `Could not load that account: ${profileResult.error.message}`,
    };
  }

  const profile = profileResult.data as {
    id: string;
    email: string;
    role: AppRole;
    company_id: string | null;
    site_id: string | null;
    business_area_id: string | null;
  } | null;

  if (!profile) {
    return {
      ok: false,
      message: "That employee does not have an account yet.",
    };
  }

  if (profile.email.toLowerCase() === session.email.toLowerCase()) {
    return {
      ok: false,
      message: "You cannot change your own account role. Ask another admin.",
    };
  }

  if (
    profile.company_id !== session.companyId ||
    profile.site_id !== session.siteId ||
    profile.business_area_id !== session.businessAreaId
  ) {
    return {
      ok: false,
      message: "You can only change accounts inside your current scope.",
    };
  }

  if (profile.role === input.role) {
    return {
      ok: true,
      message: "That account already has this role.",
    };
  }

  const update = await supabase.from("profiles").update({ role: input.role }).eq("id", profile.id);

  if (update.error) {
    return {
      ok: false,
      message: `Could not change the account role: ${update.error.message}`,
    };
  }

  revalidatePath("/personnel");

  return {
    ok: true,
    message: `${profile.email} is now ${ROLE_LABELS[input.role]}.`,
  };
}

/**
 * Sends Supabase's password recovery email from the sign-in screen.
 *
 * This action only starts the reset. Supabase creates a temporary recovery
 * session when the emailed link is opened, and the `/reset-password` page uses
 * that browser-side session to write the new password.
 */
export async function requestPasswordReset(formData: FormData) {
  const email = String(formData.get("email") ?? "").trim().toLowerCase();

  if (!email) {
    redirect("/sign-in?mode=reset&error=missing-email");
  }

  const authClient = getSupabaseServerClient();

  if (!authClient) {
    redirect("/sign-in?mode=reset&error=auth-unavailable");
  }

  const origin = await getAuthRedirectOrigin();
  const { error } = await authClient.auth.resetPasswordForEmail(email, {
    redirectTo: `${origin}/reset-password`,
  });

  if (error) {
    redirect("/sign-in?mode=reset&error=reset-failed");
  }

  redirect("/sign-in?mode=reset&notice=reset-sent");
}

export type ProfilePasswordResetState = {
  status: "idle" | "success" | "error";
  message: string;
};

export async function requestProfilePasswordReset(
  _previousState: ProfilePasswordResetState,
): Promise<ProfilePasswordResetState> {
  const session = await getAppSession();

  if (!session) {
    return {
      status: "error",
      message: "Sign in again before requesting a password change.",
    };
  }

  const authClient = getSupabaseServerClient();

  if (!authClient) {
    return {
      status: "error",
      message: "Supabase authentication is unavailable right now. Try again in a moment.",
    };
  }

  const origin = await getAuthRedirectOrigin();
  const { error } = await authClient.auth.resetPasswordForEmail(session.email, {
    redirectTo: `${origin}/reset-password`,
  });

  if (error) {
    return {
      status: "error",
      message: "Could not send the password change email. Try again in a moment.",
    };
  }

  return {
    status: "success",
    message: `Password change email sent to ${session.email}.`,
  };
}

/** Ends the current app session and sends the browser back to sign-in. */
export async function signOut() {
  await clearAppSession();
  redirect("/sign-in");
}

/**
 * Updates the admin's current viewing context without changing their actual
 * profile assignment.
 *
 * This is intentionally session-only state. Admins remain company-wide in
 * authority, but they can choose which site/business-area slice the app should
 * render at a given moment.
 */
export async function setAdminViewingScope(input: {
  siteId: string | null;
  businessAreaId: string | null;
}) {
  const session = await getAppSession();

  if (!session || session.role !== "admin") {
    return {
      ok: false,
      message: "Only admins can change the viewing scope.",
    };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return {
      ok: false,
      message: "Supabase is not configured yet. Admin viewing scope is unavailable.",
    };
  }

  const nextSiteId = input.siteId || null;
  const nextBusinessAreaId = input.businessAreaId || null;

  if (nextBusinessAreaId && !nextSiteId) {
    return {
      ok: false,
      message: "Choose a site before choosing a business area.",
    };
  }

  if (nextSiteId) {
    const siteResult = await supabase
      .from("sites")
      .select("id, company_id")
      .eq("id", nextSiteId)
      .maybeSingle();

    const site = siteResult.data as { id: string; company_id: string } | null;

    if (siteResult.error || !site || site.company_id !== session.companyId) {
      return {
        ok: false,
        message: "That site is not available in your company.",
      };
    }
  }

  if (nextBusinessAreaId) {
    const businessAreaResult = await supabase
      .from("business_areas")
      .select("id, site_id")
      .eq("id", nextBusinessAreaId)
      .maybeSingle();

    const businessArea = businessAreaResult.data as { id: string; site_id: string } | null;

    if (businessAreaResult.error || !businessArea || businessArea.site_id !== nextSiteId) {
      return {
        ok: false,
        message: "That business area does not belong to the selected site.",
      };
    }
  }

  await setAppSession({
    ...session,
    activeSiteId: nextSiteId,
    activeBusinessAreaId: nextBusinessAreaId,
  });

  return {
    ok: true,
    message: "Viewing scope updated.",
  };
}
