import { useEffect, useEffectEvent, useState } from "react";
import { AppState } from "react-native";
import type { MobileSchedule } from "../lib/mobile-calendar";
import { ApiError, loadWeek } from "./api";

export function useSchedule(token: string | null, start: string, signOut: (expired: boolean) => void) {
  const [snapshot, setSnapshot] = useState<MobileSchedule>();
  const [teamTab, setTeamTab] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);
  const expire = useEffectEvent(() => signOut(true));
  const hasPersonal = snapshot?.hasPersonal ?? !!snapshot?.personal;
  const showTeam = teamTab || !hasPersonal;
  const teamId = showTeam ? selectedId : null;
  const activeId = teamId ?? snapshot?.homeTeamId;
  // Keep the picker usable during a switch, but never attach old rows to the new team.
  const data = snapshot?.weekStart === start && snapshot.teamId === activeId ? snapshot : undefined;

  function selectTeam(id: string) {
    setTeamTab(true);
    setSelectedId(id === snapshot?.homeTeamId ? null : id);
  }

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
        const week = token ? await loadWeek(token, start, controller, teamId)
          : (await import("./preview-schedule")).previewWeek(start, teamId);
        if (active) setSnapshot(week);
      } catch (cause) {
        if (!active) return;
        if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) {
          expire();
          return;
        }
        if (teamId && cause instanceof ApiError && cause.status === 404) {
          setSnapshot(undefined);
          setSelectedId(null);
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
  }, [token, start, teamId, attempt]);

  return {
    data, error, refresh, refreshing: Boolean(data && loading),
    hasPersonal, showTeam, setShowTeam: setTeamTab, selectTeam,
    activeId, teams: snapshot?.teams ?? [],
    displayName: snapshot?.displayName,
    homeName: snapshot?.teams?.find(team => team.id === snapshot.homeTeamId)?.name ?? snapshot?.teamName,
  };
}
