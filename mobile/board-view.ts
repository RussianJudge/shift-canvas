import type { ShiftKind } from "../lib/types";

const monthDay = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

export function dateRange(start: string, end: string) {
  const format = (date: string) => monthDay.format(new Date(date + "T00:00:00Z"));
  if (start === end) return format(start);
  return format(start) + " – " + (start.slice(0, 7) === end.slice(0, 7) ? Number(end.slice(-2)) : format(end));
}

export function shiftCountText(count: number, shiftKind: ShiftKind | null) {
  const unit = shiftKind === "DAY" ? "day" : shiftKind === "NIGHT" ? "night" : "shift";
  return count + " " + unit + (count === 1 ? "" : "s");
}

export function postName(code: string) {
  return /^\d+$/.test(code) ? "Post " + code : code;
}
