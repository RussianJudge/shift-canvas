import { pushConfigured } from "@/lib/mobile-push";
import { mobileTokenHash } from "@/lib/mobile-session";
import { getSupabaseAdminClient } from "@/lib/supabase";
import { requireMobileSession } from "../auth";
import { reply, unavailable } from "../http";

async function device(request: Request) {
  const session = await requireMobileSession(request);
  if (session instanceof Response) return session;
  const hash = mobileTokenHash(request);
  const db = getSupabaseAdminClient();
  if (!hash || !db) return unavailable();

  // Disabling must still work when sending is paused or the employee is unlinked.
  if (request.method === "DELETE") {
    const { error } = await db.from("mobile_push_devices").delete().eq("session_hash", hash);
    return error ? unavailable() : reply({ enabled: false });
  }
  if (!session.employeeId || !session.companyId) return reply({ error: "No linked employee." }, 403);
  if (request.method === "GET") {
    const { data, error } = await db.from("mobile_push_devices").select("id")
      .eq("session_hash", hash).eq("employee_id", session.employeeId).maybeSingle();
    return error ? unavailable() : reply({ enabled: !!data, available: pushConfigured() });
  }
  if (!pushConfigured()) return reply({ error: "Push delivery is not configured." }, 503);
  const input = await request.json().catch(() => null);
  if (!input || typeof input.token !== "string" || Object.keys(input).length !== 1 ||
      !/^(?:Expo|Exponent)PushToken\[[A-Za-z0-9_-]{1,220}\]$/.test(input.token)) {
    return reply({ error: "Invalid device token." }, 400);
  }
  const { data, error } = await db.rpc("register_mobile_push", { p_session: hash, p_token: input.token });
  return error || data !== true ? unavailable() : reply({ enabled: true });
}

async function handle(request: Request) {
  try {
    return await device(request);
  } catch {
    return unavailable();
  }
}

export { handle as GET, handle as POST, handle as DELETE };
