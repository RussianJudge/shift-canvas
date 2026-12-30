import { redirect } from "next/navigation";

import { SignInPanel } from "@/components/sign-in-panel";
import { findActiveInvite, validToken } from "@/lib/account-invites";
import { getAppSession, getSessionHomePath } from "@/lib/auth";

export const dynamic = "force-dynamic";
export const metadata = { referrer: "no-referrer", robots: { index: false, follow: false } };

export default async function SignUpPage({
  searchParams,
}: {
  searchParams?: Promise<{ error?: string; email?: string; invite?: string; verify?: string }>;
}) {
  const session = await getAppSession();

  if (session) {
    redirect(getSessionHomePath());
  }

  const params = await searchParams;
  if (!validToken(params?.invite)) redirect("/sign-in?error=invite-required");
  const result = await findActiveInvite(params.invite, params.verify);
  if (!result.invite) redirect("/sign-in?error=" + result.error);
  const email = result.invite.email.trim().toLowerCase();
  if (params.email !== undefined && (typeof params.email !== "string" || params.email.trim().toLowerCase() !== email)) {
    redirect("/sign-in?error=invite-email-mismatch");
  }

  return (
    <SignInPanel
      key={params.verify ? "verified" : "verify"}
      error={params.error}
      initialEmail={params.verify ? email : undefined}
      inviteToken={params.invite}
      verification={params.verify}
      initialMode="create"
    />
  );
}
