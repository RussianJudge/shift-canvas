import { getScheduleEmployeeOrder, getScheduleReferenceSnapshot } from "@/lib/data";
import { isWeekStart } from "@/lib/mobile-calendar";
import { buildMobileSchedule } from "@/lib/mobile-schedule";
import { requireMobileSession } from "../auth";
import { reply, unavailable } from "../http";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const session = await requireMobileSession(request);
    if (session instanceof Response) return session;
    const start = new URL(request.url).searchParams.get("week");
    if (!isWeekStart(start)) return reply({ error: "Expected a Monday in YYYY-MM-DD format." }, 400);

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
