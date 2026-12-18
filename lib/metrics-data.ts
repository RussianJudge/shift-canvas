import "server-only";
import { getMetricsRange, getMetricsReference, projectMetricsHistory } from "./data";
import { metricsRange, shiftDateKey } from "./metrics";
import {
  getQualifications, getTeamFatigueMetrics, metricOptions, overtimeSummary,
  timeCodeSummary,
} from "./metrics-summary";
import { measureLoader } from "./server-performance";
import type { AppSession } from "./types";

export function loadMetricSections(month: string, session: AppSession) {
  const { anchor, recentStart, start } = metricsRange(month);
  const base = measureLoader("metrics.base", session.role, async () => {
    const { snapshot, homes } = await getMetricsReference(month, session);
    return { snapshot, homes, options: metricOptions(snapshot), qualifications: getQualifications(snapshot) };
  });
  const recent = measureLoader("metrics.recent", session.role, () => getMetricsRange(recentStart, anchor, session));
  const older = start === recentStart ? null : measureLoader("metrics.history", session.role, () =>
    getMetricsRange(start, shiftDateKey(recentStart, -1), session));
  const history = Promise.all([base, older, recent]).then(([{ homes }, previous, current]) =>
    projectMetricsHistory(homes, ...(previous ? [previous, current] : [current])));
  const overtime = Promise.all([base, history]).then(([{ snapshot, options, qualifications }, rows]) => ({
    snapshot: options, summary: overtimeSummary(snapshot, rows, undefined, qualifications),
  }));
  return {
    competencies: base.then(({ options, qualifications }) => ({
      snapshot: options, teams: qualifications,
    })),
    fatigue: Promise.all([base, recent]).then(([{ snapshot, options, homes }, current]) => {
      const { assignments, claims } = projectMetricsHistory(homes, current);
      return {
        snapshot: options,
        teams: getTeamFatigueMetrics({ snapshot, month, assignmentHistory: assignments, overtimeHistory: claims }),
      };
    }),
    overtime,
    timeCodes: Promise.all([base, history]).then(([{ snapshot, options }, rows]) => ({
      snapshot: options, summary: timeCodeSummary(snapshot, rows),
    })),
  };
}
