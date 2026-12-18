import "server-only";

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { cache } from "react";
import type { AppRole } from "@/lib/types";

type Loader =
  | "session" | "admin-options" | "unread-count"
  | "schedule.mine" | "schedule.team" | "schedule.sub" | "schedule.all" | "schedule.print"
  | "overtime.picker" | "overtime.future" | "overtime.board" | "mutuals"
  | "metrics.base" | "metrics.recent" | "metrics.history"
  | "personnel" | "profile" | "competencies" | "schedules" | "time-codes"
  | "notifications" | "notifications.settings";

type ReadStats = {
  calls: number;
  httpRequests: number;
  pages: number;
  rows: number;
  unknownRows: number;
  errors: number;
  sumMs: number;
};

type Timing = {
  role?: AppRole;
  stages: Record<string, number>;
  reads: Record<string, ReadStats>;
};

const requestId = cache(() => randomUUID());
const active = new AsyncLocalStorage<Timing>();
const transport = new AsyncLocalStorage<ReadStats>();
const round = (ms: number) => Math.round(ms * 100) / 100;

// Next may satisfy identical GETs with one underlying request. Count only
// Undici dispatches made within this client's fetch; never inspect its headers.
if (process.env.SCHWIFTY_PERF === "1") {
  channel("undici:request:create").subscribe(() => {
    const stats = transport.getStore();
    if (stats) stats.httpRequests++;
  });
}

// Never emit request paths, filters, response data, errors, or user identifiers.
const tables = new Set([
  "get_workspace_session_v1", "get_mutual_year_v1", "get_overtime_months_v1", "get_metrics_range_v1",
  "profiles", "employees", "schedules", "companies", "sites", "business_areas",
  "schedule_assignments", "sub_schedule_assignments", "schedule_employee_order",
  "competencies", "time_codes", "employee_competencies", "schedule_competencies",
  "sub_schedules", "sub_schedule_members", "sub_schedule_competencies", "production_units",
  "completed_sets", "overtime_claims", "manual_overtime_postings", "notifications",
  "mutual_settings", "mutual_shift_postings", "mutual_shift_applications",
  "mutual_shift_posting_dates", "mutual_shift_application_dates",
]);

// Instrument only clients created in a measured read. Forward to the framework's
// fetch unchanged; PostgREST's Content-Range reports actual rows without a clone.
export function measuredFetch(): typeof fetch | undefined {
  if (process.env.SCHWIFTY_PERF !== "1") return;
  const timing = active.getStore();
  if (!timing) return;

  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const table = url.pathname.split("/").at(-1) ?? "";
    const key = tables.has(table) ? table : "other";
    const stats = timing.reads[key] ??= { calls: 0, httpRequests: 0, pages: 0, rows: 0, unknownRows: 0, errors: 0, sumMs: 0 };
    stats.calls++;
    if (url.searchParams.has("offset") && url.searchParams.has("limit")) stats.pages++;
    const start = performance.now();
    try {
      const response = await transport.run(stats, () => fetch(input, init));
      if (!response.ok) {
        stats.errors++;
      } else if (init?.method !== "HEAD") {
        const range = response.headers.get("content-range");
        const bounds = range?.match(/^(\d+)-(\d+)\//);
        if (bounds) stats.rows += Number(bounds[2]) - Number(bounds[1]) + 1;
        else if (!range?.startsWith("*/") && response.status !== 204) stats.unknownRows++;
      }
      return response;
    } catch (error) {
      stats.errors++;
      throw error;
    } finally {
      stats.sumMs = round(stats.sumMs + performance.now() - start);
    }
  };
}

export function startStage(name: "roster" | "references" | "assignments" | "projections" | "history" | "shape") {
  if (process.env.SCHWIFTY_PERF !== "1") return;
  const timing = active.getStore();
  if (!timing) return;
  const start = performance.now();
  return () => {
    timing.stages[name] = round((timing.stages[name] ?? 0) + performance.now() - start);
  };
}

export function measureLoader<T>(loader: Loader, role: AppRole | undefined, read: () => Promise<T>): Promise<T> {
  if (process.env.SCHWIFTY_PERF !== "1") return read();
  const timing: Timing = { role, stages: {}, reads: {} };
  const trace = requestId();
  return active.run(timing, async () => {
    const start = performance.now();
    let completed = false;
    try {
      const result = await read();
      if (loader === "session" && result && typeof result === "object" && "role" in result) {
        const role = result.role;
        if (role === "worker" || role === "admin" || role === "leader") timing.role = role;
      }
      completed = true;
      return result;
    } finally {
      const wallMs = round(performance.now() - start);
      const stats = Object.values(timing.reads);
      const rows = stats.reduce((n, stat) => n + stat.rows, 0);
      console.info(JSON.stringify({
        event: "workspace.loader", trace, loader, ...timing, completed, wallMs,
        deployment: process.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 8) ?? "local",
        region: process.env.VERCEL_REGION ?? "local",
        calls: stats.reduce((n, stat) => n + stat.calls, 0),
        httpRequests: stats.reduce((n, stat) => n + stat.httpRequests, 0),
        sumFetchMs: round(stats.reduce((n, stat) => n + stat.sumMs, 0)),
        size: rows < 100 ? "small" : rows < 1000 ? "medium" : "large",
      }));
    }
  });
}
