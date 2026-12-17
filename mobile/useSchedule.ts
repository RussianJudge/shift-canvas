import { useEffect, useEffectEvent, useState } from "react";
import { AppState } from "react-native";
import type { MobileSchedule } from "../lib/mobile-calendar";
import { ApiError, loadWeek } from "./api";

export function useSchedule(token: string | null, start: string, signOut: (expired: boolean) => void) {
  const [snapshot, setSnapshot] = useState<MobileSchedule>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const expire = useEffectEvent(() => signOut(true));
  const data = snapshot?.weekStart === start ? snapshot : undefined;

  function refresh() {
    setAttempt(n => n + 1);
  }

  useEffect(() => {
    const listener = AppState.addEventListener("change", state => {
      if (state === "active") refresh();
    });
    return () => listener.remove();
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    async function fetchWeek() {
      try {
        const week = token ? await loadWeek(token, start, controller)
          : (await import("./preview-schedule")).previewWeek(start);
        if (active) setSnapshot(week);
      } catch (cause) {
        if (!active) return;
        if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) {
          expire();
          return;
        }
        setError(cause instanceof ApiError ? cause.message : "Unable to load schedule.");
      } finally {
        if (active) setLoading(false);
      }
    }
    void fetchWeek();
    return () => {
      active = false;
      controller.abort();
    };
  }, [token, start, attempt]);

  return { data, error, refresh, refreshing: Boolean(data && loading) };
}
