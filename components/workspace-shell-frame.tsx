import { WorkspaceShell, type AdminScopePayload } from "@/components/workspace-shell";
import type { AppSession } from "@/lib/types";
import { countUnreadNotificationsForViewer, getAdminScopeOptions } from "@/lib/data";
import { measureLoader } from "@/lib/server-performance";

async function loadAdminScope(viewer: AppSession): Promise<AdminScopePayload> {
  const { sites, businessAreas } = await measureLoader("admin-options", viewer.role, () => getAdminScopeOptions(viewer));

  return {
    companyName: viewer.companyName,
    activeSiteId: viewer.activeSiteId ?? null,
    activeBusinessAreaId: viewer.activeBusinessAreaId ?? null,
    sites,
    businessAreas,
  };
}

export function WorkspaceShellFrame({
  viewer,
  children,
}: {
  viewer: AppSession;
  children: React.ReactNode;
}) {
  // The viewer already contains the effective scope. Neither sidebar query
  // needs to finish before the page and its scoped loaders can start.
  const unreadCountPromise = measureLoader("unread-count", viewer.role, () => countUnreadNotificationsForViewer(viewer));
  const adminScopePromise = viewer.role === "admin" ? loadAdminScope(viewer).catch(() => null) : undefined;

  return (
    <WorkspaceShell
      viewer={viewer}
      adminScopePromise={adminScopePromise}
      unreadCountPromise={unreadCountPromise}
    >
      {children}
    </WorkspaceShell>
  );
}
