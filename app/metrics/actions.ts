"use server";

import { requireAppSession } from "@/lib/auth";
import { getMetricsRange, getMetricsReference, projectMetricsHistory } from "@/lib/data";
import {
  getWindowStart, isMetricsMonth, metricsRange, METRIC_WINDOWS,
  type MetricsFilter, type OvertimeWindow,
} from "@/lib/metrics";
import { getQualifiedPeople, metricOptions, overtimeSummary, overtimeTeams } from "@/lib/metrics-summary";
import type { TransferRoster } from "@/lib/metrics-transfer";

async function viewer(month: string) {
  if (!isMetricsMonth(month)) throw new Error("Invalid month.");
  return requireAppSession(["admin", "leader"]);
}

export async function loadTransferRoster(month: string): Promise<TransferRoster> {
  const { snapshot } = await getMetricsReference(month, await viewer(month));
  return {
    competencies: metricOptions(snapshot).competencies,
    schedules: snapshot.schedules.map(({ id, name, employees }) => ({
      id, name, employees: employees.map(({ id, name, role, competencyIds }) => ({ id, name, role, competencyIds })),
    })),
  };
}

export async function loadQualifiedPeople(month: string, team: string, post: string) {
  const { snapshot } = await getMetricsReference(month, await viewer(month));
  return getQualifiedPeople(snapshot, team, post);
}

async function readOvertime(month: string, filter: MetricsFilter, window: OvertimeWindow) {
  const session = await viewer(month);
  const valid = (ids: unknown) => ids === null || (Array.isArray(ids) && ids.every(id => typeof id === "string"));
  if (!METRIC_WINDOWS.includes(window) || !valid(filter?.teams) || !valid(filter?.competencies)) {
    throw new Error("Invalid metrics settings.");
  }
  const { start, anchor } = metricsRange(month);
  const from = getWindowStart(anchor, window);
  const lower = from < start ? start : from;
  const [{ snapshot, homes }, rows] = await Promise.all([
    getMetricsReference(month, session), getMetricsRange(lower, anchor, session),
  ]);
  return { snapshot, history: projectMetricsHistory(homes, rows), lower, anchor };
}

export async function loadFilteredOvertime(month: string, filter: MetricsFilter) {
  const { snapshot, history } = await readOvertime(month, filter, "ytd");
  return overtimeSummary(snapshot, history, filter);
}

export async function loadOvertimePeople(month: string, filter: MetricsFilter, window: OvertimeWindow, team: string) {
  const { snapshot, history, lower, anchor } = await readOvertime(month, filter, window);
  const card = overtimeTeams(snapshot, history, lower, anchor, filter).find(row => row.scheduleId === team);
  return card?.allOvertimePeople ?? [];
}
