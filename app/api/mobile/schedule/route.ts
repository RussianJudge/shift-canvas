import { loadAccountSession } from "@/lib/account-session";
import { getScheduleEmployeeOrder, getScheduleReferenceSnapshot } from "@/lib/data";
import { isWeekStart } from "@/lib/mobile-calendar";
import { buildMobileSchedule } from "@/lib/mobile-schedule";
import { mobileTokenHash } from "@/lib/mobile-session";
import { getSupabaseAdminClient } from "@/lib/supabase";
import { reply, unauthorized, unavailable } from "../http";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const hash = mobileTokenHash(request);
  if (!hash) return unauthorized();
  const start = new URL(request.url).searchParams.get("week");
  if (!isWeekStart(start)) return reply({ error: "Expected a Monday in YYYY-MM-DD format." }, 400);

  try {
    const db = getSupabaseAdminClient();
    if (!db) return unavailable();
    const { data, error } = await db.from("mobile_sessions").select("user_id")
      .eq("token_hash", hash).gt("expires_at", new Date().toISOString()).maybeSingle();
    if (error) return unavailable();
    if (!data) return unauthorized();

    const account = await loadAccountSession(data.user_id, { includeNames: false });
    if (!account.ok) return account.reason === "profile-missing" ? unauthorized() : unavailable();
    const { session } = account;
    const [snapshot, order] = await Promise.all([
      getScheduleReferenceSnapshot(start.slice(0, 7), session, {
        mobileWeek: { start, employeeId: session.employeeId, scheduleId: session.scheduleId },
        includeEmployeeCompetencies: false,
        includeAssignments: true, includeSubScheduleAssignments: true,
        includeProjectedAssignments: true, includeAwayAssignments: true,
      }),
      getScheduleEmployeeOrder(session),
    ]);
    return reply(buildMobileSchedule(snapshot, session, start, order));
  } catch {
    return unavailable();
  }
}
