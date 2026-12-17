import { loadAccountSession, verifyPassword } from "@/lib/account-session";
import { authSessionId, createMobileSession, mobileTokenHash } from "@/lib/mobile-session";
import { getSupabaseAdminClient } from "@/lib/supabase";
import { reply, unavailable } from "../http";

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = body?.password;
  if (!email || email.length > 320 || typeof password !== "string" || !password || password.length > 4096) {
    return reply({ error: "Enter your email and password." }, 400);
  }

  try {
    const db = getSupabaseAdminClient();
    if (!db) return unavailable();
    const auth = await verifyPassword(email, password);
    if (!auth.ok) {
      if (auth.reason === "auth-unavailable") return unavailable();
      if (auth.reason === "rate-limited") return reply({ error: "Too many attempts. Try again later." }, 429);
      return reply({ error: "Check your email and password." }, 401);
    }

    const account = await loadAccountSession(auth.user.id, { includeNames: false });
    if (!account.ok) {
      return account.reason === "profile-missing"
        ? reply({ error: "No workspace profile. Contact your administrator." }, 403)
        : unavailable();
    }

    const { token, tokenHash, expiresAt } = createMobileSession();
    const [insert] = await Promise.all([
      db.from("mobile_sessions").insert({
        token_hash: tokenHash, user_id: auth.user.id,
        auth_session_id: authSessionId(auth.session.access_token), expires_at: expiresAt,
      }),
      db.from("mobile_sessions").delete().eq("user_id", auth.user.id).lte("expires_at", new Date().toISOString()),
    ]);
    if (insert.error) return unavailable();
    return reply({ token, expiresAt });
  } catch {
    return unavailable();
  }
}

export async function DELETE(request: Request) {
  const hash = mobileTokenHash(request);
  if (!hash) return reply({ error: "Invalid session." }, 401);
  try {
    const db = getSupabaseAdminClient();
    if (!db) return unavailable();
    const { error } = await db.from("mobile_sessions").delete().eq("token_hash", hash);
    return error ? unavailable() : reply({ ok: true });
  } catch {
    return unavailable();
  }
}
