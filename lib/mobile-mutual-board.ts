import type { AppSession, MutualsSnapshot } from "./types";
import type { ApprovalSide, MobileMutuals } from "./mobile-mutuals";
import { siteToday } from "./mobile-calendar";
import { getMutualDateLimit, isMutualExchangeComplete } from "./mutuals";

export function buildMobileMutuals(snapshot: MutualsSnapshot, session: AppSession, now = new Date()): MobileMutuals {
  const { employeeId, role } = session;
  const home = snapshot.schedules.find(team => team.employees.some(person => person.id === employeeId));
  const names = new Map(snapshot.schedules.flatMap(team => team.employees.map(person => [
    person.id, [person.firstName, person.lastName].filter(Boolean).join(" ") || person.name,
  ] as const)));
  const leaderTeam = session.scheduleId ?? home?.id;
  const today = siteToday(now);
  const board: MobileMutuals = {
    year: snapshot.month.slice(0, 4), today,
    limit: getMutualDateLimit(snapshot.settings.postingHorizonMonths, now),
    maximum: snapshot.settings.maxShiftsPerPosting,
    requiresApproval: snapshot.settings.requireLeaderApproval,
    rotation: home ? {
      name: home.name, startDate: home.startDate, dayShiftDays: home.dayShiftDays,
      nightShiftDays: home.nightShiftDays, offDays: home.offDays,
    } : null,
    posts: [], swaps: [],
  };

  for (const post of snapshot.postings) {
    if (!post.dates.length) continue;
    const own = post.ownerEmployeeId === employeeId;
    const ownerName = names.get(post.ownerEmployeeId) ?? post.ownerEmployeeName;
    if (post.status === "open") {
      const active = post.applications.filter(offer => offer.status === "open");
      const mine = active.filter(offer => offer.applicantEmployeeId === employeeId);
      board.posts.push({
        id: post.id, status: "open", own, team: post.ownerScheduleName, name: ownerName,
        dates: post.dates, shiftKinds: post.shiftKinds, count: active.length,
        canApply: !!home && !own && home.id !== post.ownerScheduleId && !mine.length,
        offers: (own ? active : mine).map(offer => ({
          id: offer.id, name: names.get(offer.applicantEmployeeId) ?? offer.applicantEmployeeName, team: offer.applicantScheduleName,
          dates: offer.dates, shiftKinds: offer.shiftKinds,
        })),
      });
      continue;
    }

    if (post.status !== "accepted" && post.status !== "pending_leader_approval") continue;
    const chosen = post.applications.find(offer => offer.id === post.acceptedApplicationId);
    if (!chosen?.dates.length) continue;
    const applicant = chosen.applicantEmployeeId === employeeId;
    const pending = post.status === "pending_leader_approval";
    const canManage = (team: string) => role === "admin" || (role === "leader" && leaderTeam === team);
    const canReject = pending && (canManage(post.ownerScheduleId) || canManage(chosen.applicantScheduleId));
    if (!own && !applicant && !canReject) continue;

    // Each participant covers the other person's dates, not their own posting.
    const ownerWorks = {
      worker: own ? "You" : ownerName, team: chosen.applicantScheduleName,
      dates: chosen.dates, shiftKinds: chosen.shiftKinds,
    };
    const applicantWorks = {
      worker: applicant ? "You" : names.get(chosen.applicantEmployeeId) ?? chosen.applicantEmployeeName,
      team: post.ownerScheduleName,
      dates: post.dates, shiftKinds: post.shiftKinds,
    };
    function approval(side: ApprovalSide, team: string, teamId: string, approved: boolean) {
      return { side, team, approved, canApprove: !approved && canManage(teamId) };
    }
    board.swaps.push({
      id: post.id, status: isMutualExchangeComplete(post, today) ? "completed" : post.status,
      coverage: applicant ? [applicantWorks, ownerWorks] : [ownerWorks, applicantWorks],
      approvals: pending ? [
        approval("owner", post.ownerScheduleName, post.ownerScheduleId, !!post.ownerLeaderApprovedAt),
        approval("applicant", chosen.applicantScheduleName, chosen.applicantScheduleId, !!post.applicantLeaderApprovedAt),
      ] : [],
      canReject,
    });
  }

  board.posts.sort((a, b) => a.dates[0].localeCompare(b.dates[0]));
  board.swaps.sort((a, b) => a.coverage[0].dates[0].localeCompare(b.coverage[0].dates[0]));
  return board;
}
