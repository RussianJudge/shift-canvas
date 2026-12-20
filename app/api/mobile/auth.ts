import { loadAccountSession } from "@/lib/account-session";
import { mobileTokenHash } from "@/lib/mobile-session";
import { getSupabaseAdminClient } from "@/lib/supabase";
import { unauthorized, unavailable } from "./http";

export async function requireMobileSession(request: Request) {
  const hash = mobileTokenHash(request);
  if (!hash) return unauthorized();
  const db = getSupabaseAdminClient();
  if (!db) return unavailable();
  const { data, error } = await db.from("mobile_sessions").select("user_id")
    .eq("token_hash", hash).gt("expires_at", new Date().toISOString()).maybeSingle();
  if (error) return unavailable();
  if (!data) return unauthorized();

  const account = await loadAccountSession(data.user_id, { includeNames: false });
  if (!account.ok) return account.reason === "profile-missing" ? unauthorized() : unavailable();
  return account.session;
}
