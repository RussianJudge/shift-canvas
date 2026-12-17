import { Suspense } from "react";

import { ProfilePanel } from "@/components/profile-panel";
import { LoadingPanelFrame, LoadingProfileCards } from "@/components/workspace-loading";
import { WorkspaceShellFrame } from "@/components/workspace-shell-frame";
import { requireAppSession } from "@/lib/auth";
import { measureLoader } from "@/lib/server-performance";
import { getProfileSnapshot } from "@/lib/data";

export const dynamic = "force-dynamic";

async function ProfileBoard({ session }: { session: Awaited<ReturnType<typeof requireAppSession>> }) {
  const snapshot = await measureLoader("profile", session.role, () => getProfileSnapshot(session));
  return <ProfilePanel snapshot={snapshot} viewer={session} />;
}

function ProfileBoardFallback() {
  return (
    <LoadingPanelFrame title="My Profile">
      <LoadingProfileCards />
    </LoadingPanelFrame>
  );
}

export default async function ProfilePage() {
  const session = await requireAppSession(["admin", "leader", "worker"]);

  return (
    <WorkspaceShellFrame viewer={session}>
      <Suspense fallback={<ProfileBoardFallback />}>
        <ProfileBoard session={session} />
      </Suspense>
    </WorkspaceShellFrame>
  );
}
