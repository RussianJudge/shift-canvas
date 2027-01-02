import type { AppSession, SchedulePageSnapshot } from "@/lib/types";
import { buildScheduleHref } from "@/lib/schedule-context";

export function teamPreviewAudience(viewer: AppSession) {
  if (!viewer.profileId || !viewer.companyId) return null;
  return JSON.stringify([
    viewer.profileId, viewer.role, viewer.employeeId, viewer.scheduleId,
    viewer.companyId, viewer.siteId, viewer.businessAreaId,
    viewer.activeSiteId, viewer.activeBusinessAreaId,
  ]);
}

export const TEAM_PREVIEW_LIFETIME_MS = 5 * 60_000;

/** Pages without a month can return to the last Team view. An explicit month wins. */
export function teamReturnHref(href: string, snapshot: SchedulePageSnapshot | undefined, selectedMonth: string | null) {
  if (!snapshot?.selectedScheduleId || !/^\/schedule\?month=\d{4}-\d{2}$/.test(href)) return null;
  if (selectedMonth && selectedMonth !== snapshot.month) return null;
  return buildScheduleHref(snapshot.month, { kind: "main", scheduleId: snapshot.selectedScheduleId });
}

/** One display-only result per tab. Never persist a roster or use it to authorize a request. */
export function createTeamPreviewCache() {
  let last: {
    audience: string;
    snapshot: SchedulePageSnapshot;
    savedAt: number;
  } | null = null;
  const listeners = new Set<() => void>();

  function clear() {
    if (!last) return;
    last = null;
    listeners.forEach(notify => notify());
  }

  function read(audience: string | null) {
    if (!last || last.audience !== audience) return null;
    const age = Date.now() - last.savedAt;
    return age >= 0 && age < TEAM_PREVIEW_LIFETIME_MS ? last : null;
  }

  return {
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    remember(audience: string | null, snapshot: SchedulePageSnapshot) {
      const id = snapshot.selectedScheduleId;
      last = audience && id && id !== "all" && snapshot.schedules.some(team => team.id === id)
        ? { audience, snapshot, savedAt: Date.now() }
        : null;
      listeners.forEach(notify => notify());
    },
    read,
    match(audience: string | null, month: string, scheduleId: string | null) {
      const entry = read(audience);
      return entry && entry.snapshot.month === month && entry.snapshot.selectedScheduleId === scheduleId
        ? entry : null;
    },
    clear,
    retainOnly(audience: string | null) {
      if (!read(audience)) clear();
    },
  };
}
