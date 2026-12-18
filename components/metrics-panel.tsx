import type { FatigueBand } from "@/lib/metrics-summary";

/** Pads "top 3" lists with blanks so metric cards keep a stable height. */
export function padMetricPeopleRows<T extends { employeeId: string; employeeName: string }>(rows: T[], size = 3) {
  return Array.from({ length: size }, (_, index) => rows[index] ?? null);
}

/** Generic version used for non-person metric rows that still need stable height. */
export function padMetricRows<T>(rows: T[], size = 3) {
  return Array.from({ length: size }, (_, index) => rows[index] ?? null);
}

/** Compact label used to show which day the rolling windows are anchored to. */
export function formatAnchorDateLabel(isoDate: string) {
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${isoDate}T00:00:00Z`));
}

export function formatFragilityScore(score: number) {
  return score.toFixed(1);
}

export function formatFatigueBandLabel(band: FatigueBand) {
  switch (band) {
    case "green":
      return "Good";
    case "amber":
      return "Caution";
    case "red":
      return "Warning";
    case "critical":
      return "Critical";
  }
}
