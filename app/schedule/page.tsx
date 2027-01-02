import { Suspense } from "react";
import { cookies } from "next/headers";

import { AllShiftsGrid } from "@/components/all-shifts-grid";
import { PersonalScheduleView } from "@/components/personal-schedule-view";
import { ScheduleScopeToggle } from "@/components/schedule-scope-toggle";
import { MonthlyScheduler } from "@/components/monthly-scheduler";
import { TeamSchedulePending } from "@/components/team-schedule-pending";
import { ScheduleRouteLoading } from "@/components/route-loading";
import { ScheduleContextSelector } from "@/components/schedule-context-selector";
import { SubSchedulesPanel } from "@/components/sub-schedules-panel";
import { WorkspaceShellFrame } from "@/components/workspace-shell-frame";
import { canManageWorkspace, requireAppSession } from "@/lib/auth";
import { getPersonalScheduleView, getSchedulePageSnapshot, getSubSchedulesSnapshot } from "@/lib/data";
import { measureLoader } from "@/lib/server-performance";
import { canAccessScheduleContext, parseScheduleContextParam } from "@/lib/schedule-context";
import {
  SCHEDULE_SCOPE_COOKIE,
  resolveScheduleScope,
  type ScheduleScope,
} from "@/lib/schedule-scope";
import { getCurrentDateKey, getCurrentMonthKey } from "@/lib/scheduling";
import { teamPreviewAudience } from "@/lib/team-schedule-preview";

export const dynamic = "force-dynamic";

function isMonthKey(value: string | undefined) {
  return Boolean(value && /^\d{4}-(0[1-9]|1[0-2])$/.test(value));
}

/** Streams the expensive month snapshot after the workspace shell is already visible. */
async function ScheduleBoard({
  session,
  month,
  scheduleParam,
  autoCreate,
  scope,
}: {
  session: Awaited<ReturnType<typeof requireAppSession>>;
  month: string;
  scheduleParam: string | null;
  autoCreate: boolean;
  scope: ScheduleScope;
}) {
  const scopeToggle = (
    <ScheduleScopeToggle key="schedule-scope" scope={scope} month={month} schedule={scheduleParam} />
  );
  if (scope === "mine") {
    const personal = await measureLoader("schedule.mine", session.role, () => getPersonalScheduleView(month, session));
    return (
      <PersonalScheduleView
        {...personal}
        month={month}
        location={[session.siteName, session.businessAreaName].filter(Boolean).join(" · ") || null}
        canViewTeam
        scheduleParam={scheduleParam}
        initialToday={getCurrentDateKey("America/Edmonton")}
        scopeToggle={scopeToggle}
      />
    );
  }

  const context = parseScheduleContextParam(scheduleParam);
  const canManageSubSchedules = canManageWorkspace(session);
  if (context?.kind === "sub" && canManageSubSchedules) {
    const sub = await measureLoader("schedule.sub", session.role, () => getSubSchedulesSnapshot(month, session));
    if (canAccessScheduleContext(context, session, sub.subSchedules.map(entry => entry.id))) {
      return (
        <SubSchedulesPanel
          snapshot={sub}
          initialSelectedSubScheduleId={context.subScheduleId}
          autoCreate={autoCreate}
          scheduleContextSelector={
            <ScheduleContextSelector
              key="schedule-context-selector"
              month={month}
              context={context}
              schedules={sub.schedules.map(({ id, name }) => ({ id, name }))}
              subSchedules={sub.subSchedules.map(({ id, name, isArchived }) => ({ id, name, isArchived }))}
              canManageSubSchedules
            />
          }
        />
      );
    }
  }

  // Never pass an inaccessible sub-schedule ID through as a main shift.
  const requested = context?.kind === "sub" ? null : scheduleParam;
  if (context?.kind === "all") {
    const snapshot = await measureLoader("schedule.all", session.role, () =>
      getSchedulePageSnapshot(month, session, requested),
    );
    return <AllShiftsGrid snapshot={snapshot} month={month} />;
  }

  const audience = teamPreviewAudience(session);
  const snapshot = await measureLoader("schedule.team", session.role, () =>
    getSchedulePageSnapshot(month, session, requested),
  ).catch((error) => {
    console.error("Team schedule could not load", error);
    return null;
  });
  if (!snapshot) {
    return <TeamSchedulePending audience={audience} month={month} scheduleId={requested} failed />;
  }

  return (
    <MonthlyScheduler
      key={snapshot.selectedScheduleId}
      previewAudience={audience}
      initialSnapshot={snapshot}
      canEdit={canManageWorkspace(session)}
      canManageSetBuilder={session.role !== "worker"}
      canManageSubSchedules={canManageSubSchedules}
      canSwitchSchedule={true}
      forcedScheduleId={null}
      initialSelectedScheduleId={snapshot.selectedScheduleId}
      scopeToggle={scopeToggle}
    />
  );
}

export default async function SchedulePage({
  searchParams,
}: {
  searchParams?: Promise<{ month?: string; schedule?: string; new?: string; scope?: string }>;
}) {
  const session = await requireAppSession(["admin", "leader", "worker"]);
  const currentMonth = getCurrentMonthKey("America/Edmonton");
  const resolvedSearchParams = searchParams ? await searchParams : undefined;
  const month = isMonthKey(resolvedSearchParams?.month) ? resolvedSearchParams!.month! : currentMonth;
  const cookieStore = await cookies();
  const scope = resolveScheduleScope({
    param: resolvedSearchParams?.scope,
    stored: cookieStore.get(SCHEDULE_SCOPE_COOKIE)?.value,
    role: session.role,
  });
  // Kept raw: the context is resolved and authorised inside the board, where
  // the scoped sub-schedule list is available.
  const scheduleParam = resolvedSearchParams?.schedule?.trim() || session.scheduleId || null;
  const autoCreate = resolvedSearchParams?.new === "1";
  const audience = teamPreviewAudience(session);
  const isTeam = scope === "team" && parseScheduleContextParam(scheduleParam)?.kind === "main";

  return (
    <WorkspaceShellFrame viewer={session}>
      <Suspense
        key={JSON.stringify([audience, month, scheduleParam, scope])}
        fallback={isTeam ? (
          <TeamSchedulePending audience={audience} month={month} scheduleId={scheduleParam} />
        ) : <ScheduleRouteLoading month={month} />}
      >
        <ScheduleBoard
          session={session}
          month={month}
          scheduleParam={scheduleParam}
          autoCreate={autoCreate}
          scope={scope}
        />
      </Suspense>
    </WorkspaceShellFrame>
  );
}
