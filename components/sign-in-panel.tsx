"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useFormStatus } from "react-dom";

import { requestInviteVerification, requestPasswordReset, signIn, signUp } from "@/app/auth-actions";
import { BrandLockup } from "@/components/brand-lockup";

type AuthMode = "sign-in" | "create" | "reset";

function getErrorMessage(error: string | undefined) {
  if (error === "missing-email") {
    return "Enter an email address to sign in.";
  }

  if (error === "missing-password") {
    return "Enter your password to sign in.";
  }

  if (error === "missing-name") {
    return "Enter your first and last name to create an account.";
  }

  if (error === "auth-unavailable") {
    return "Supabase authentication is unavailable right now. Try again in a moment.";
  }

  if (error === "invalid-credentials") {
    return "That email or password is not correct.";
  }

  if (error === "profile-missing") {
    return "Your login works, but workspace access is not active. Ask an admin to review your account.";
  }

  if (error === "password-mismatch") {
    return "Those passwords do not match.";
  }

  if (error === "account-exists") {
    return "That email already has an account. Sign in instead.";
  }

  if (error === "weak-password") {
    return "Choose a stronger password. Supabase rejected that password.";
  }

  if (error === "signup-failed") {
    return "Could not create that account. Check the details and try again.";
  }

  if (error === "reset-failed") {
    return "Could not send a reset email. Check the address and try again.";
  }

  if (error === "invite-invalid") {
    return "That invitation is no longer valid. Use the latest email or ask an admin for a new invitation.";
  }

  if (error === "invite-required") return "Schwifty is invitation only. Ask your leader or admin for an invitation.";
  if (error === "invite-limited") return "Check your inbox or wait a minute before trying again. If needed, ask for a new invitation.";
  if (error === "invite-send-failed") return "Email delivery failed. Please try again in a minute or contact your admin.";

  if (error === "invite-expired") {
    return "That sign-up invite has expired. Ask an admin for a new link.";
  }

  if (error === "invite-used") {
    return "That sign-up invite has already been used.";
  }

  if (error === "invite-email-mismatch") {
    return "Use the invited email address for this sign-up link.";
  }

  if (error === "unknown-email") {
    return "That email does not have access yet.";
  }

  return "";
}

function getNoticeMessage(notice: string | undefined) {
  if (notice === "invite-sent") {
    return "Check the invited email address for your private account setup link.";
  }

  if (notice === "account-created-sign-in-failed") {
    return "Your account was created, but we could not complete sign-in automatically. Sign in with your new credentials.";
  }

  if (notice === "account-created-pending-access") {
    return "Your account was created, but your workspace access is still being set up. An admin may need to finish linking your profile.";
  }

  if (notice === "reset-sent") {
    return "If that email has an account, a password reset link is on the way.";
  }

  return "";
}

function AuthSubmitButton({
  isCreateMode,
  isResetMode,
  isVerifyMode,
}: {
  isCreateMode: boolean;
  isResetMode: boolean;
  isVerifyMode: boolean;
}) {
  const { pending } = useFormStatus();

  return (
    <button type="submit" className="primary-button auth-submit" disabled={pending}>
      {isVerifyMode ? (pending ? "Sending..." : "Send verification email") : pending
        ? isCreateMode
          ? "Creating account..."
          : isResetMode
            ? "Sending reset link..."
            : "Signing in..."
        : isCreateMode
          ? "Create account"
          : isResetMode
            ? "Send reset link"
            : "Sign in"}
    </button>
  );
}

export function SignInPanel({
  error,
  notice,
  initialEmail,
  inviteToken,
  verification,
  initialMode = "sign-in",
}: {
  error?: string;
  notice?: string;
  initialEmail?: string;
  inviteToken?: string;
  verification?: string;
  initialMode?: AuthMode;
}) {
  const router = useRouter();
  const [mode, setMode] = useState<AuthMode>(initialMode);
  const errorMessage = getErrorMessage(error);
  const noticeMessage = getNoticeMessage(notice);
  const isCreateMode = mode === "create" && !!inviteToken && !!verification;
  const isVerifyMode = mode === "create" && !!inviteToken && !verification;
  const isResetMode = mode === "reset";
  const formAction = isVerifyMode ? requestInviteVerification : isCreateMode ? signUp : isResetMode ? requestPasswordReset : signIn;

  return (
    <section className="auth-shell">
      <div className="auth-panel">
        <div className="auth-panel__copy">
          <BrandLockup size="compact" />
          <h1 className="auth-title">
            {isVerifyMode ? "Verify Email" : isCreateMode ? "Create Account" : isResetMode ? "Reset Password" : "Sign In"}
          </h1>
          <p className="auth-subtitle">
            {isVerifyMode
              ? "Use the link in your invitation email to finish setup, or request a new email below."
              : isCreateMode
              ? "Set your password to accept your invitation to Schwifty."
              : isResetMode
                ? "Enter your email and we will send a secure password reset link."
                : "Sign in with your Schwifty account. New here? Ask your leader or admin for an invitation."}
          </p>
        </div>

        <form action={formAction} className="auth-form">
          {inviteToken ? <input type="hidden" name="inviteToken" value={inviteToken} /> : null}
          {isCreateMode ? <input type="hidden" name="verification" value={verification} /> : null}

          {isCreateMode ? (
            <div className="auth-name-grid">
              <label className="field">
                <span>First Name</span>
                <input
                  type="text"
                  name="firstName"
                  placeholder="First name"
                  autoComplete="given-name"
                  required
                />
              </label>

              <label className="field">
                <span>Last Name</span>
                <input
                  type="text"
                  name="lastName"
                  placeholder="Last name"
                  autoComplete="family-name"
                  required
                />
              </label>
            </div>
          ) : null}

          {!isVerifyMode ? <label className="field">
            <span>Email</span>
            <input
              type="email"
              name="email"
              placeholder="you@company.com"
              autoComplete="email"
              defaultValue={initialEmail ?? ""}
              readOnly={isCreateMode}
              required
            />
          </label> : null}

          {!isResetMode && !isVerifyMode ? (
            <label className="field">
              <span>Password</span>
              <input
                type="password"
                name="password"
                placeholder={isCreateMode ? "Create a password" : "Enter your password"}
                autoComplete={isCreateMode ? "new-password" : "current-password"}
                required
              />
            </label>
          ) : null}

          {isCreateMode ? (
            <label className="field">
              <span>Confirm Password</span>
              <input
                type="password"
                name="confirmPassword"
                placeholder="Re-enter your password"
                autoComplete="new-password"
                required
              />
            </label>
          ) : null}

          {errorMessage ? <p className="auth-error">{errorMessage}</p> : null}
          {!errorMessage && noticeMessage ? <p className="auth-notice">{noticeMessage}</p> : null}

          <AuthSubmitButton isCreateMode={isCreateMode} isResetMode={isResetMode} isVerifyMode={isVerifyMode} />
        </form>

        {isCreateMode || isVerifyMode || isResetMode ? (
          <div className="auth-mode-switch">
            <span>{isResetMode ? "Remember your password?" : "Already have an account?"}</span>
            {!isResetMode ? (
              <Link href="/sign-in" className="ghost-button">
                Sign in
              </Link>
            ) : (
              /* Reset is a mode of this page, not a page of its own, so going
                 back is a state change. Linking to /sign-in left the panel
                 exactly where it was: from the button the URL never changed,
                 and from ?mode=reset the initial state had already been read.
                 The replace clears the parameter so a refresh does not return
                 here. */
              <button
                type="button"
                className="ghost-button"
                onClick={() => {
                  setMode("sign-in");
                  router.replace("/sign-in");
                }}
              >
                Sign in
              </button>
            )}
          </div>
        ) : (
          <div className="auth-mode-actions">
            <button
              type="button"
              className="ghost-button auth-mode-switch__full-button"
              onClick={() => setMode("reset")}
            >
              Forgot password?
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
