"use client";

import { useEffect, useState, useSyncExternalStore } from "react";

import { MonthlyScheduler } from "@/components/monthly-scheduler";
import { ScheduleRouteLoading } from "@/components/route-loading";
import { teamPreviewCache } from "@/components/team-preview-cache";
import { TEAM_PREVIEW_LIFETIME_MS } from "@/lib/team-schedule-preview";

/** Only mounted inside the verified Team route, never in the public loading shell. */
export function TeamSchedulePending({
  audience, month, scheduleId, failed = false,
}: {
  audience: string | null;
  month: string;
  scheduleId: string | null;
  failed?: boolean;
}) {
  const preview = useSyncExternalStore(
    teamPreviewCache.subscribe,
    () => teamPreviewCache.match(audience, month, scheduleId),
    () => null,
  );
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (failed) return;
    const timer = window.setTimeout(() => setSlow(true), 12_000);
    return () => window.clearTimeout(timer);
  }, [failed]);
  useEffect(() => {
    if (!preview) return;
    const delay = preview.savedAt + TEAM_PREVIEW_LIFETIME_MS - Date.now();
    const timer = window.setTimeout(teamPreviewCache.clear, Math.max(0, delay));
    return () => window.clearTimeout(timer);
  }, [preview]);

  if (!preview && !failed && !slow) return <ScheduleRouteLoading month={month} />;

  const status = (
    <div role="status" className="team-preview-status">
      <strong>{failed ? "Could not load the latest schedule." : "Updating schedule..."}</strong>
      {preview ? <span>Previous view, read-only</span> : null}
      {failed || slow ? (
        <button type="button" className="ghost-button" onClick={() => window.location.reload()}>
          Retry
        </button>
      ) : null}
    </div>
  );
  if (!preview) return <section className="panel-frame">{status}</section>;

  return (
    <MonthlyScheduler
      initialSnapshot={preview.snapshot}
      initialSelectedScheduleId={preview.snapshot.selectedScheduleId}
      previewStatus={status}
      forcedScheduleId={null}
      canEdit={false}
      canManageSetBuilder={false}
      canManageSubSchedules={false}
      canSwitchSchedule={false}
    />
  );
}
