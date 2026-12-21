import { getScheduleReferenceSnapshot } from "@/lib/data";
import { isWeekStart } from "@/lib/mobile-calendar";
import { buildMobileSchedule } from "@/lib/mobile-schedule";
import { requireMobileSession } from "../auth";
import { reply, unavailable } from "../http";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const session = await requireMobileSession(request);
    if (session instanceof Response) return session;
    const params = new URL(request.url).searchParams;
    const start = params.get("week");
    if (!isWeekStart(start)) return reply({ error: "Expected a Monday in YYYY-MM-DD format." }, 400);
    const teamId = params.get("team");
    if (teamId !== null && (!teamId.trim() || teamId.length > 128 || params.getAll("team").length !== 1)) {
      return reply({ error: "Expected one team ID." }, 400);
    }

    const snapshot = await getScheduleReferenceSnapshot(start.slice(0, 7), session, {
      mobileWeek: { start, employeeId: session.employeeId, scheduleId: session.scheduleId, teamId },
      includeEmployeeCompetencies: false,
      includeAssignments: true, includeSubScheduleAssignments: true,
      includeProjectedAssignments: true, includeAwayAssignments: true,
    });
    const schedule = buildMobileSchedule(snapshot, session, start, snapshot.scheduleEmployeeOrderBySchedule, teamId);
    if (teamId && !schedule.teamId) return reply({ error: "This team is no longer available." }, 404);
    return reply(schedule);
  } catch {
    return unavailable();
  }
}
