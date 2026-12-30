import "server-only";

import { createHash, randomBytes } from "node:crypto";
import { getSupabaseAdminClient } from "@/lib/supabase";
import type { AppRole } from "@/lib/types";

export function invitationToken() {
  return randomBytes(32).toString("hex");
}

export function inviteHash(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

export function validToken(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

type Invitation = {
  id: string;
  email: string;
  first_name: string;
  last_name: string;
  role: AppRole;
  expires_at: string;
  used_at: string | null;
  verification_hash: string | null;
  verification_sent_at: string | null;
  verification_sends: number;
};

// The copyable Personnel link is not proof of access to the invited mailbox.
export async function findActiveInvite(token: unknown, verification?: unknown) {
  if (!validToken(token) || (verification !== undefined && !validToken(verification))) {
    return { error: "invite-invalid" } as const;
  }
  const db = getSupabaseAdminClient();
  if (!db) return { error: "auth-unavailable" } as const;
  const { data, error } = await db.from("account_invites")
    .select("id,email,first_name,last_name,role,expires_at,used_at,verification_hash,verification_sent_at,verification_sends")
    .eq("token_hash", inviteHash(token))
    .maybeSingle<Invitation>();
  if (error) return { error: "auth-unavailable" } as const;
  if (!data || (verification !== undefined && data.verification_hash !== inviteHash(verification))) {
    return { error: "invite-invalid" } as const;
  }
  if (data.used_at) return { error: "invite-used" } as const;
  if (!(Date.parse(data.expires_at) > Date.now())) return { error: "invite-expired" } as const;
  return { invite: data } as const;
}

export function invitePath(token: string, verification?: string, error?: string) {
  const query = new URLSearchParams({ invite: token });
  if (verification) query.set("verify", verification);
  if (error) query.set("error", error);
  return "/sign-up?" + query;
}
