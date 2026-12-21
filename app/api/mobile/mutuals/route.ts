import { getMutualsSnapshot } from "@/lib/data";
import { siteToday } from "@/lib/mobile-calendar";
import { buildMobileMutuals } from "@/lib/mobile-mutual-board";
import type { MobileMutualChange } from "@/lib/mobile-mutuals";
import {
  acceptMutualApplicationForSession, applyToMutualPostingForSession, approveMutualPostingForSession,
  createMutualPostingForSession, rejectMutualPostingForSession, withdrawMutualApplicationForSession,
  withdrawMutualPostingForSession,
} from "@/lib/mutual-actions";
import { shiftForDate } from "@/lib/scheduling";
import type { AppSession } from "@/lib/types";
import { requireMobileSession } from "../auth";
import { reply, unavailable } from "../http";

export const dynamic = "force-dynamic";

const yearPattern = /^20\d{2}$/;

async function loadBoard(year: string, session: AppSession) {
  const snapshot = await getMutualsSnapshot(year + "-01", session, { requireRoster: true });
  return buildMobileMutuals(snapshot, session);
}

export async function GET(request: Request) {
  try {
    const session = await requireMobileSession(request);
    if (session instanceof Response) return session;
    const year = new URL(request.url).searchParams.get("year") ?? siteToday().slice(0, 4);
    if (!yearPattern.test(year)) return reply({ error: "Expected a four-digit year." }, 400);
    return reply(await loadBoard(year, session));
  } catch {
    return unavailable();
  }
}

function isDate(value: unknown) {
  if (typeof value !== "string" || !/^20\d{2}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(value + "T00:00:00Z");
  return Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value;
}

function validChange(value: unknown): value is MobileMutualChange {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { action, year, id, offerId, dates, side } = value as Record<string, unknown>;
  if (typeof year !== "string" || !yearPattern.test(year)) return false;
  const only = (...fields: string[]) => Object.keys(value).every(key => ["year", "action", ...fields].includes(key));
  const validId = (key: unknown) => typeof key === "string" && key.length > 0 && key.length <= 128;
  if (action === "create" || action === "apply") {
    return (action === "create" ? only("dates") : only("id", "dates") && validId(id)) &&
      Array.isArray(dates) && dates.length > 0 && dates.every(isDate) && new Set(dates).size === dates.length;
  }
  if (!validId(id)) return false;
  if (action === "accept" || action === "withdraw") return only("id", "offerId") && validId(offerId);
  if (action === "approve") return only("id", "side") && (side === "owner" || side === "applicant");
  return (action === "cancel" || action === "reject") && only("id");
}

async function submit(session: AppSession, change: MobileMutualChange) {
  const board = await loadBoard(change.year, session);
  const stale = () => reply({ error: "This mutual has changed or is unavailable. Check the updated board." }, 409);
  const success = (result: { ok: boolean; message: string }) =>
    result.ok ? reply({ ok: true, message: result.message }) : stale();

  if (change.action === "approve" || change.action === "reject") {
    const swap = board.swaps.find(item => item.id === change.id && item.status === "pending_leader_approval");
    if (!swap?.canReject) return stale();
    if (change.action === "reject") return success(await rejectMutualPostingForSession(session, { postingId: change.id }));
    if (!swap.approvals.some(side => side.side === change.side && side.canApprove)) return stale();
    return success(await approveMutualPostingForSession(session, { postingId: change.id, side: change.side }));
  }

  const employeeId = session.employeeId;
  if (!employeeId) return stale();
  if (change.action === "create" || change.action === "apply") {
    const rotation = board.rotation;
    if (!rotation || change.dates.some(date => date < board.today.slice(0, 4) + "-01-01" ||
      date > board.limit || shiftForDate(rotation, date) === "OFF")) {
      return reply({ error: "Choose your regular shifts within the posting window." }, 409);
    }
    if (change.action === "create") {
      if (!change.dates.some(date => date.startsWith(board.year + "-"))) return stale();
      if (board.maximum !== null && change.dates.length > board.maximum) {
        return reply({ error: "This posting exceeds your shift limit." }, 409);
      }
      return success(await createMutualPostingForSession(session, { employeeId, dates: change.dates }));
    }
  }

  const post = board.posts.find(item => item.id === change.id);
  if (!post) return stale();
  switch (change.action) {
    case "apply":
      if (!post.canApply || post.dates.length !== change.dates.length) return stale();
      return success(await applyToMutualPostingForSession(session, { postingId: post.id, employeeId, dates: change.dates }));
    case "cancel":
      if (!post.own) return stale();
      return success(await withdrawMutualPostingForSession(session, { postingId: post.id }));
    case "accept":
    case "withdraw": {
      const offer = post.offers.find(item => item.id === change.offerId);
      if (!offer || post.own !== (change.action === "accept")) return stale();
      const input = { postingId: post.id, applicationId: offer.id };
      if (change.action === "withdraw") return success(await withdrawMutualApplicationForSession(session, input));
      if (offer.dates.length !== post.dates.length) return stale();
      return success(await acceptMutualApplicationForSession(session, input));
    }
  }
}

export async function POST(request: Request) {
  try {
    const session = await requireMobileSession(request);
    if (session instanceof Response) return session;
    const change: unknown = await request.json().catch(() => null);
    if (!validChange(change)) return reply({ error: "Invalid mutual request." }, 400);
    return await submit(session, change);
  } catch {
    return unavailable();
  }
}
