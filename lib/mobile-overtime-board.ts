import { createHash } from "node:crypto";
import type { MobileOvertime, MobileOvertimeCard } from "@/lib/mobile-overtime";
import {
  buildOvertimePostings, getClaimStatus, getVisiblePostingsForEmployee, indexOvertimeBoard,
  needsTurnaroundConfirmation, overtimeGroupKey, type OvertimePosting,
} from "@/lib/overtime-board";
import { isPostingInThePast } from "@/lib/overtime-eligibility";
import { shiftForDate } from "@/lib/scheduling";
import type { ClaimOvertimePostingInput, ReleaseOvertimePostingInput, SchedulerSnapshot } from "@/lib/types";

// Identifies the precise choice shown, not an authorization token. The server
// rebuilds the allowed actions for the current employee on every submission.
function cardId(...values: unknown[]) {
  return createHash("sha256").update(JSON.stringify(values)).digest("base64url");
}

function teamName(name: string, main: boolean) {
  return main && /^\d+$/.test(name) ? "Shift " + name : name;
}

export function buildMobileOvertime(
  snapshot: SchedulerSnapshot, months: string[], employeeId: string | null, today: string,
) {
  const index = indexOvertimeBoard(snapshot);
  const employee = employeeId ? index.employeeMap[employeeId] ?? null : null;
  const board: MobileOvertime = { month: snapshot.month, months, linked: !!employee, available: [], claims: [] };
  const claimInputs = new Map<string, ClaimOvertimePostingInput>();
  const releaseInputs = new Map<string, ReleaseOvertimePostingInput>();
  const groups = new Map<string, OvertimePosting[]>();
  for (const posting of buildOvertimePostings(snapshot, index)) {
    if (!posting.openShifts || isPostingInThePast(posting.dates, today) ||
        (employee && posting.claimedEmployeeIds.includes(employee.id))) continue;
    const key = overtimeGroupKey(posting);
    const group = groups.get(key) ?? [];
    group.push(posting);
    groups.set(key, group);
  }

  const offers = new Map<string, MobileOvertimeCard>();
  for (const group of groups.values()) {
    for (const post of getVisiblePostingsForEmployee(group, employee)) {
      const { scheduleId, subScheduleId, competencyId, timeCodeId, dates, shiftKind,
        manualPostingId, coverageCompetencyId, swapEmployeeId } = post;
      const target = { scheduleId, subScheduleId, competencyId, timeCodeId, dates,
        manualPostingId, coverageCompetencyId, swapEmployeeId };
      // Equal automatic slots are interchangeable. A change to dates, target,
      // coverage or swap partner, however, must invalidate the previous card.
      const id = cardId("claim", employeeId, target, shiftKind);
      const existing = offers.get(id);
      if (existing) {
        existing.openSlots += post.openShifts / dates.length;
        continue;
      }
      const status = getClaimStatus(employee, post, snapshot, today, index.conflicts);
      if (employee && status.canClaim) claimInputs.set(id, { ...target, employeeId: employee.id });
      offers.set(id, {
        id, team: teamName(post.scheduleName, !!scheduleId), dates, shiftKind,
        code: post.competencyCode, label: post.competencyLabel,
        coverageCode: swapEmployeeId ? post.coverageCompetencyCode : null,
        openSlots: post.openShifts / dates.length,
        blockedReason: !employee ? "No linked team." : status.canClaim ? null : status.reason,
        needsConfirmation: status.canClaim && needsTurnaroundConfirmation(employee, post, snapshot),
      });
    }
  }
  board.available = [...offers.values()].sort((a, b) => a.dates[0].localeCompare(b.dates[0]));

  // Use actual claim rows, not inferred staffing. A manual slot stays filled
  // until its last date is released, so keep its remaining dates together.
  const manual = new Map(snapshot.manualOvertimePostings.map(post => [post.id, post]));
  const claims = new Map<string, typeof snapshot.overtimeClaims>();
  for (const claim of snapshot.overtimeClaims) {
    if (!employee || claim.employeeId !== employee.id || claim.date < today ||
        !claim.date.startsWith(snapshot.month + "-")) continue;
    const key = JSON.stringify([claim.manualPostingId ?? claim.id, claim.scheduleId, claim.subScheduleId,
      claim.competencyId, claim.timeCodeId]);
    const rows = claims.get(key) ?? [];
    rows.push(claim);
    claims.set(key, rows);
  }
  for (const rows of claims.values()) {
    const { scheduleId, subScheduleId, employeeId, competencyId, timeCodeId, manualPostingId, date } = rows[0];
    const schedule = scheduleId ? index.scheduleMap[scheduleId] : null;
    const team = schedule ?? (subScheduleId ? index.subScheduleMap[subScheduleId] : null);
    const post = competencyId ? index.competencyMap[competencyId] : timeCodeId ? index.timeCodeMap[timeCodeId] : null;
    if (!team || !post || !!scheduleId === !!subScheduleId || !!competencyId === !!timeCodeId) continue;
    const dates = rows.map(row => row.date).sort();
    const input = { scheduleId, subScheduleId, employeeId, competencyId, timeCodeId, dates };
    const id = cardId("release", input, rows.map(row => row.id).sort(), manualPostingId);
    const kind = (manualPostingId && manual.get(manualPostingId)?.shiftKind) ||
      (schedule && shiftForDate(schedule, date));
    releaseInputs.set(id, input);
    board.claims.push({
      id, team: teamName(team.name, !!scheduleId), dates, shiftKind: kind === "OFF" ? null : kind,
      code: post.code, label: post.label, coverageCode: null, openSlots: 0, blockedReason: null, needsConfirmation: false,
    });
  }
  board.claims.sort((a, b) => a.dates[0].localeCompare(b.dates[0]));
  return { board, claimInputs, releaseInputs };
}
