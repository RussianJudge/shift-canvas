import { Suspense } from "react";

import { OvertimePanel } from "@/components/overtime-panel";
import { OvertimeRouteLoading } from "@/components/route-loading";
import { WorkspaceShellFrame } from "@/components/workspace-shell-frame";
import { requireAppSession } from "@/lib/auth";
import { getOvertimePageData } from "@/lib/data";
import { getCurrentMonthKey } from "@/lib/scheduling";

export const dynamic = "force-dynamic";

async function OvertimeBoard({
  session,
  requestedMonth,
  currentMonth,
}: {
  session: Awaited<ReturnType<typeof requireAppSession>>;
  requestedMonth?: string;
  currentMonth: string;
}) {
  const { availableMonths, snapshot } = await getOvertimePageData(currentMonth, requestedMonth, session);
  return <OvertimePanel snapshot={snapshot} availableMonths={availableMonths} viewer={session} />;
}

export default async function OvertimePage({
  searchParams,
}: {
  searchParams?: Promise<{ month?: string }>;
}) {
  const session = await requireAppSession(["admin", "leader", "worker"]);
  const currentMonth = getCurrentMonthKey("America/Edmonton");
  const resolvedSearchParams = searchParams ? await searchParams : undefined;

  return (
    <WorkspaceShellFrame viewer={session}>
      <Suspense
        key={resolvedSearchParams?.month ?? currentMonth}
        fallback={<OvertimeRouteLoading viewer={session} month={currentMonth} />}
      >
        <OvertimeBoard
          session={session}
          requestedMonth={resolvedSearchParams?.month}
          currentMonth={currentMonth}
        />
      </Suspense>
    </WorkspaceShellFrame>
  );
}
