import type { Competency, Schedule, TimeCode } from "./types";

export type MetricOptions = {
  month: string;
  schedules: Pick<Schedule, "id" | "name">[];
  competencies: Pick<Competency, "id" | "code" | "label" | "colorToken">[];
  timeCodes: Pick<TimeCode, "id" | "code" | "label">[];
};
export type MetricsFilter = {
  teams: string[] | null;
  competencies: string[] | null;
};
export const ALL_METRICS: MetricsFilter = { teams: null, competencies: null };
export const METRIC_WINDOWS = ["30d", "90d", "1y", "ytd"] as const;
export type OvertimeWindow = typeof METRIC_WINDOWS[number];
export type WindowSummary<T> = Record<OvertimeWindow, T>;

export function isMetricsMonth(month: unknown): month is string {
  return typeof month === "string" && /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(month);
}

export const NORMAL_FATIGUE_CYCLE = 6;
export const FATIGUE_LOOKBACK_DAYS = 30;

/** Shifts an ISO date string by whole days while keeping the result in UTC. */
export function shiftDateKey(dateKey: string, deltaDays: number) {
  const [year, month, day] = dateKey.split("-").map(Number);
  const shifted = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return shifted.toISOString().slice(0, 10);
}

/** Counts calendar days between two ISO date keys in UTC. */
export function daysBetweenDateKeys(startDate: string, endDate: string) {
  const [startYear, startMonth, startDay] = startDate.split("-").map(Number);
  const [endYear, endMonth, endDay] = endDate.split("-").map(Number);
  const startTime = Date.UTC(startYear, startMonth - 1, startDay);
  const endTime = Date.UTC(endYear, endMonth - 1, endDay);

  return Math.max(0, Math.round((endTime - startTime) / 86_400_000));
}

/** Returns the first day included in the selected overtime time window. */
export function getWindowStart(today: string, window: OvertimeWindow) {
  switch (window) {
    case "30d":
      return shiftDateKey(today, -29);
    case "90d":
      return shiftDateKey(today, -89);
    case "1y":
      return shiftDateKey(today, -364);
    case "ytd":
      return `${today.slice(0, 4)}-01-01`;
  }
}

/** Returns the last day inside the selected snapshot month. */
function getMonthEndDateKey(month: string) {
  const [year, monthNumber] = month.split("-").map(Number);
  const monthEnd = new Date(Date.UTC(year, monthNumber, 0));
  return monthEnd.toISOString().slice(0, 10);
}

/**
 * Uses the literal last day of the selected month as the reporting anchor.
 *
 * This makes the rolling windows read as "what would 30d / 90d / 1Y / YTD look
 * like as of the end of the chosen month?" instead of blending that question
 * with today's real date.
 */
export function getMetricsAnchorDate(month: string) {
  return getMonthEndDateKey(month);
}

export function metricsRange(month: string) {
  const anchor = getMetricsAnchorDate(month);
  const start = getWindowStart(anchor, "ytd");
  const lookback = shiftDateKey(month + "-01", -FATIGUE_LOOKBACK_DAYS);
  // History is currently capped at Jan 1. Rotation still applies before it.
  return { anchor, start, recentStart: lookback < start ? start : lookback };
}
