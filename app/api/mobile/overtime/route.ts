import { getOvertimePageData } from "@/lib/data";
import { siteToday } from "@/lib/mobile-calendar";
import type { MobileOvertimeChange } from "@/lib/mobile-overtime";
import { buildMobileOvertime } from "@/lib/mobile-overtime-board";
import { claimOvertimeForSession, releaseOvertimeForSession } from "@/lib/overtime-actions";
import type { AppSession } from "@/lib/types";
import { requireMobileSession } from "../auth";
import { reply, unavailable } from "../http";

export const dynamic = "force-dynamic";

const monthPattern = /^20\d{2}-(0[1-9]|1[0-2])$/;

async function loadBoard(session: AppSession, month?: string) {
  const today = siteToday();
  const { snapshot, availableMonths } = await getOvertimePageData(today.slice(0, 7), month, session, {
    requireCompleteSnapshot: true,
  });
  return { snapshot, ...buildMobileOvertime(snapshot, availableMonths, session.employeeId, today) };
}

export async function GET(request: Request) {
  try {
    const session = await requireMobileSession(request);
    if (session instanceof Response) return session;
    const month = new URL(request.url).searchParams.get("month");
    if (month !== null && !monthPattern.test(month)) return reply({ error: "Expected YYYY-MM." }, 400);
    const { board } = await loadBoard(session, month ?? undefined);
    return reply(board);
  } catch {
    return unavailable();
  }
}

function validChange(value: unknown): value is MobileOvertimeChange {
  if (!value || typeof value !== "object") return false;
  const change = value as Partial<MobileOvertimeChange>;
  return Object.keys(value).every(key => ["action", "id", "month", "confirmedNightShiftTurnaround"].includes(key)) &&
    (change.action === "claim" || change.action === "release") &&
    typeof change.month === "string" && monthPattern.test(change.month) &&
    typeof change.id === "string" && /^[a-zA-Z0-9_-]{43}$/.test(change.id) &&
    (change.confirmedNightShiftTurnaround === undefined || typeof change.confirmedNightShiftTurnaround === "boolean");
}

export async function POST(request: Request) {
  try {
    const session = await requireMobileSession(request);
    if (session instanceof Response) return session;
    const change: unknown = await request.json().catch(() => null);
    if (!validChange(change)) return reply({ error: "Invalid overtime request." }, 400);
    const { snapshot, board, claimInputs, releaseInputs } = await loadBoard(session, change.month);
    const stale = () => reply({ error: "Overtime has changed. Check the updated shifts before trying again." }, 409);
    if (!board.linked || board.month !== change.month) return stale();

    if (change.action === "release") {
      const input = releaseInputs.get(change.id);
      if (!input) return stale();
      const result = await releaseOvertimeForSession(session, input);
      return result.ok ? reply({ ok: true }) : unavailable();
    }

    const input = claimInputs.get(change.id);
    const card = board.available.find(item => item.id === change.id);
    if (!input || !card) return stale();
    if (card.needsConfirmation && !change.confirmedNightShiftTurnaround) {
      return reply({ error: "Confirm your modified schedule before claiming this day shift." }, 409);
    }
    const result = await claimOvertimeForSession(session, {
      ...input, confirmedNightShiftTurnaround: change.confirmedNightShiftTurnaround,
    }, snapshot);
    return result.ok ? reply({ ok: true }) : stale();
  } catch {
    return unavailable();
  }
}
