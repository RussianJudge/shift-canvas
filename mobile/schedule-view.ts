import type { MobileDay } from "../lib/mobile-calendar";
import type { UpcomingEntry } from "../lib/personal-schedule";
import { shiftCountText } from "./board-view";

export function teamLabel(name: string) {
  return /^\d+$/.test(name) ? "Shift " + name : name;
}

export function scheduleShift(entry: MobileDay | UpcomingEntry) {
  // A loan marker carries the home rotation, not the shift worked at the destination.
  if (!entry.code || (entry.code === "LN" && entry.shiftLabel === "On loan")) return null;
  if (!entry.isWorking) return entry.code === "MUT" ? null : "OFF";
  return entry.shiftKind;
}

export function scheduleCard(entry: MobileDay | UpcomingEntry, homeTeam: string) {
  const shiftKind = scheduleShift(entry);
  return {
    team: entry.workTeam ? teamLabel(entry.workTeam) : homeTeam,
    code: entry.code,
    detail: entry.workTeam ? null : entry.detail,
    shiftKind,
    badge: (shiftKind === "DAY" || shiftKind === "NIGHT") && "dayCount" in entry
      ? shiftCountText(entry.dayCount, shiftKind)
      : entry.shiftLabel,
  };
}
