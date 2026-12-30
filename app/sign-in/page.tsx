import { redirect } from "next/navigation";

import { SignInPanel } from "@/components/sign-in-panel";
import { invitePath, validToken } from "@/lib/account-invites";
import { getAppSession, getSessionHomePath } from "@/lib/auth";

export const dynamic = "force-dynamic";

export default async function SignInPage({
  searchParams,
}: {
  searchParams?: Promise<{ error?: string; notice?: string; mode?: string; email?: string; invite?: string }>;
}) {
  const session = await getAppSession();

  if (session) {
    redirect(getSessionHomePath());
  }

  const resolvedSearchParams = searchParams ? await searchParams : undefined;
  if (resolvedSearchParams?.mode === "create") {
    redirect(validToken(resolvedSearchParams.invite)
      ? invitePath(resolvedSearchParams.invite)
      : "/sign-in?error=invite-required");
  }

  return (
    <SignInPanel
      error={resolvedSearchParams?.error}
      notice={resolvedSearchParams?.notice}
      initialEmail={resolvedSearchParams?.email}
      initialMode={resolvedSearchParams?.mode === "reset" ? "reset" : "sign-in"}
    />
  );
}
