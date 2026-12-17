import { Suspense } from "react";

import { PersonnelPanel } from "@/components/personnel-panel";
import { LoadingPanelFrame, LoadingTable, LoadingToolbarFields } from "@/components/workspace-loading";
import { WorkspaceShellFrame } from "@/components/workspace-shell-frame";
import { requireAppSession } from "@/lib/auth";
import { measureLoader } from "@/lib/server-performance";
import { getEmployeeAccounts, getPersonnelSnapshot } from "@/lib/data";
import { formatMonthLabel, getCurrentMonthKey } from "@/lib/scheduling";

export const dynamic = "force-dynamic";

async function PersonnelBoard({
  session,
  month,
}: {
  session: Awaited<ReturnType<typeof requireAppSession>>;
  month: string;
}) {
  const [snapshot, accounts] = await measureLoader("personnel", session.role, () =>
    Promise.all([getPersonnelSnapshot(month, session), getEmployeeAccounts(session)]),
  );
  return <PersonnelPanel snapshot={snapshot} viewer={session} accounts={accounts} />;
}

function PersonnelBoardFallback({ month }: { month: string }) {
  return (
    <LoadingPanelFrame
      title="Personnel"
      toolbar={
        <LoadingToolbarFields
          className="workspace-toolbar workspace-toolbar--personnel-page"
          fields={[
            { label: "Month", value: formatMonthLabel(month) },
            { label: "Rows", value: "Loading roster..." },
            { label: "Scope", value: "Loading workspace..." },
          ]}
        />
      }
    >
      <LoadingTable columns={["First name", "Last name", "Email", "Shift", "Competencies", "Actions"]} rows={6} />
    </LoadingPanelFrame>
  );
}

export default async function PersonnelPage() {
  const session = await requireAppSession(["admin", "leader"]);
  const month = getCurrentMonthKey("America/Edmonton");

  return (
    <WorkspaceShellFrame viewer={session}>
      <Suspense key={month} fallback={<PersonnelBoardFallback month={month} />}>
        <PersonnelBoard session={session} month={month} />
      </Suspense>
    </WorkspaceShellFrame>
  );
}
