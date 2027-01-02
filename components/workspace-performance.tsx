"use client";

import { createContext, useContext, useEffect } from "react";
import type { AppRole } from "@/lib/types";

const enabled = process.env.NEXT_PUBLIC_SCHWIFTY_PERF === "1";
const routes = [
  "/schedule", "/schedule/print", "/overtime", "/mutuals", "/metrics", "/personnel",
  "/schedules", "/competencies", "/time-codes", "/profile", "/notifications", "/notifications/settings",
] as const;
type Route = typeof routes[number];
type Action = "sidebar" | "month" | "year" | "team" | "scope" | "history" | "entry";
type Section = "competencies" | "overtime" | "fatigue" | "fragility" | "time-codes";
type Marker = "shell" | "preview" | "ready" | Section;
type Visit = {
  route: Route;
  mode: "document" | "client" | "bfcache";
  action: Action;
  start: number;
  seen: Set<Marker>;
};

const pendingKey = "schwifty:perf:document";
const deployment = process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA?.slice(0, 8) ?? "local";
export const PerformanceRole = createContext<AppRole | undefined>(undefined);
let visit: Visit | undefined;

function routeFor(path: string) {
  return routes.find((route) => path === route);
}

function start(route: Route, mode: Visit["mode"], action: Action, start: number) {
  visit = { route, mode, action, start, seen: new Set() };
  performance.mark("schwifty:navigation", {
    startTime: Math.max(0, start - performance.timeOrigin),
    detail: { route, mode, action },
  });
}

export function navigationTime() {
  return enabled ? performance.timeOrigin + performance.now() : 0;
}

// Keep the original tap time across location.assign. Never persist a query or an ID.
export function beginNavigation(href: string, action: Action, documentLoad = false, now = navigationTime()) {
  if (!enabled) return;
  const path = href.split("?")[0];
  const route = routeFor(path === "/sub-schedules" ? "/schedule" : path);
  if (!route) return;
  if (documentLoad) {
    try {
      sessionStorage.setItem(pendingKey, JSON.stringify({ route, action, start: now }));
    } catch {
      // With storage disabled, time the new document from its own navigation start.
    }
  } else start(route, "client", action, now);
}

function documentVisit(route: Route) {
  let time = performance.timeOrigin;
  let action: Action = "entry";
  try {
    const stored = sessionStorage.getItem(pendingKey);
    sessionStorage.removeItem(pendingKey);
    const pending = stored && JSON.parse(stored);
    if (pending?.route === route && Number.isFinite(pending.start) &&
        time >= pending.start && time - pending.start < 60000 &&
        ["sidebar", "team", "scope", "month"].includes(pending.action)) {
      time = pending.start;
      action = pending.action;
    }
  } catch {
    // Storage may be unavailable in a private browsing context.
  }
  start(route, "document", action, time);
}

function record(stage: Marker, role?: AppRole, count?: number) {
  const route = routeFor(location.pathname);
  if (!route) return;
  if (!visit) documentVisit(route);
  const current = visit;
  if (!current || current.route !== route || current.seen.has(stage)) return;
  current.seen.add(stage);
  const elapsedMs = Math.round(performance.timeOrigin + performance.now() - current.start);
  const size = count === undefined ? undefined : count === 0 ? "empty" : count < 100 ? "small" : count < 1000 ? "medium" : "large";
  const detail = { route, role, deployment, action: current.action, mode: current.mode, elapsedMs, size };
  function emit(name: string) {
    performance.mark("schwifty:" + name, { detail });
    console.info(JSON.stringify({ event: "workspace.browser", stage: name, ...detail }));
  }
  emit(stage);
  if (route === "/metrics" && stage !== "shell" && stage !== "ready") {
    const sections = current.seen.size - Number(current.seen.has("shell"));
    if (sections === 1) emit("first-section");
    if (sections === 5) emit("last-section");
  }
}

export function WorkspaceMilestone({
  stage = "ready", month, count, role: explicitRole,
}: {
  stage?: Marker;
  month?: string;
  count?: number;
  role?: AppRole;
}) {
  const contextRole = useContext(PerformanceRole);
  const role = explicitRole ?? contextRole;
  useEffect(() => {
    if (!enabled) return;
    // Wait for a paint after the hydrated content commits, not the loading fallback.
    const path = location.pathname;
    const current = visit;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (path !== location.pathname || (current && current !== visit && visit?.action !== "history")) return;
        const requested = new URLSearchParams(location.search).get("month");
        if (month && requested && requested !== month && (path === "/schedule" || path === "/metrics")) return;
        record(stage, role, count);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [stage, role, month, count]);
  return null;
}

export function useNavigationHistory(role: AppRole) {
  useEffect(() => {
    if (!enabled) return;
    function onPop() {
      if (visit?.mode === "bfcache" && navigationTime() - visit.start < 100) return;
      beginNavigation(location.pathname, "history");
    }
    function onLink(event: MouseEvent) {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest("a") : null;
      if (!link || link.target || link.origin !== location.origin || link.closest(".workspace-sidebar")) return;
      beginNavigation(link.pathname, "entry");
    }
    function onRestore(event: PageTransitionEvent) {
      const route = routeFor(location.pathname);
      if (!event.persisted || !route) return;
      start(route, "bfcache", "history", performance.timeOrigin + performance.now());
      const restored = visit;
      requestAnimationFrame(() => {
        if (restored !== visit) return;
        record("shell", role);
        record("ready", role);
      });
    }
    window.addEventListener("popstate", onPop);
    window.addEventListener("pageshow", onRestore);
    document.addEventListener("click", onLink, true);
    return () => {
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("pageshow", onRestore);
      document.removeEventListener("click", onLink, true);
    };
  }, [role]);
}
