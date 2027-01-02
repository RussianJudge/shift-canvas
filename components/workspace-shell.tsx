"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
  type MouseEvent,
} from "react";
import Link from "next/link";
import { Suspense, use } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";

import { setAdminViewingScope, signOut } from "@/app/auth-actions";
import { BrandLockup } from "@/components/brand-lockup";
import { teamPreviewCache } from "@/components/team-preview-cache";
import { beginNavigation, navigationTime, PerformanceRole, useNavigationHistory, WorkspaceMilestone } from "@/components/workspace-performance";
import { Button, IconButton } from "@/components/ui/button";
import { Select } from "@/components/ui/field";
import { deriveInitials } from "@/lib/initials";
import { teamPreviewAudience, teamReturnHref } from "@/lib/team-schedule-preview";
import {
  SIDEBAR_COLLAPSE_STORAGE_KEY,
  resolveSidebarCollapseForViewport,
  serializeSidebarCollapsePreference,
} from "@/lib/sidebar-preference";
import type { AppSession } from "@/lib/types";

const MOBILE_SIDEBAR_MAX_WIDTH = 600;
const MONTH_ROUTE_HREFS = new Set(["/schedule", "/overtime", "/metrics", "/mutuals", "/sub-schedules"]);

type WorkspaceNavigationGuard = (href: string) => Promise<boolean> | boolean;
type WorkspaceNavigationGuardSetter = (guard: WorkspaceNavigationGuard | null) => void;
const WorkspaceNavigationGuardContext = createContext<WorkspaceNavigationGuardSetter>(() => {});

export function useWorkspaceNavigationGuard(guard: WorkspaceNavigationGuard | null) {
  const setNavigationGuard = useContext(WorkspaceNavigationGuardContext);

  useEffect(() => {
    setNavigationGuard(guard);

    return () => {
      setNavigationGuard(null);
    };
  }, [guard, setNavigationGuard]);
}

function getCurrentMonthKey(now = new Date()) {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  return `${now.getFullYear()}-${month}`;
}

function isValidMonthParam(value: string | null) {
  return Boolean(value && /^\d{4}-\d{2}$/.test(value));
}

function resolveWorkspaceRouteTargets({
  href,
  fallbackMonth,
  selectedMonth,
}: {
  href: string;
  fallbackMonth: string;
  selectedMonth: string | null;
}) {
  const month = isValidMonthParam(selectedMonth) ? selectedMonth : fallbackMonth;
  const navigationHref = MONTH_ROUTE_HREFS.has(href) ? `${href}?month=${month}` : href;

  return {
    navigationHref,
  };
}

function getWorkspaceRoutePath(href: string) {
  const [pathname] = href.split("?");
  return pathname ?? href;
}

function shouldUseDocumentNavigation(href: string) {
  return getWorkspaceRoutePath(href) === "/schedule";
}

function isWorkspaceRouteActive(pathname: string, href: string) {
  return pathname === getWorkspaceRoutePath(href);
}

type NavLinkProps = {
  href: string;
  activeHref: string;
  label: string;
  icon: React.ReactNode;
  canPrefetch: boolean;
  onNavigate: (event: MouseEvent<HTMLAnchorElement>, href: string) => void;
};

const prefetchedRoutes = new Set<string>();

/** Small presentational wrapper so nav link semantics stay consistent everywhere. */
function NavLink({
  href,
  activeHref,
  label,
  icon,
  canPrefetch,
  onNavigate,
}: NavLinkProps) {
  const pathname = usePathname();
  const isActive = isWorkspaceRouteActive(pathname, activeHref);
  const router = useRouter();
  const timer = useRef<number | null>(null);

  const cancel = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
  }, []);
  useEffect(() => cancel, [cancel, href, canPrefetch, isActive]);

  // Default Link prefetch warms every visible item. Only warm a deliberate
  // desktop destination, and only when the click can reuse the router cache.
  function warmRoute() {
    if (!canPrefetch || isActive || shouldUseDocumentNavigation(href) ||
        prefetchedRoutes.has(href) || timer.current !== null ||
        !window.matchMedia("(hover: hover) and (pointer: fine)").matches) return;
    timer.current = window.setTimeout(() => {
      timer.current = null;
      if (prefetchedRoutes.has(href)) return;
      prefetchedRoutes.add(href);
      router.prefetch(href);
    }, 200);
  }

  return (
    <Link
      href={href}
      prefetch={false}
      onMouseEnter={warmRoute}
      onMouseLeave={cancel}
      onFocus={warmRoute}
      onBlur={cancel}
      className={`workspace-nav-link ${isActive ? "workspace-nav-link--active" : ""}`}
      title={label}
      aria-current={isActive ? "page" : undefined}
      onClick={(event) => {
        cancel();
        onNavigate(event, href);
      }}
    >
      <span className="workspace-nav-icon">{icon}</span>
      <strong>{label}</strong>
    </Link>
  );
}

export type AdminScopePayload = {
  companyName: string;
  activeSiteId: string | null;
  activeBusinessAreaId: string | null;
  sites: Array<{ id: string; name: string }>;
  businessAreas: Array<{ id: string; siteId: string; name: string }>;
};

/**
 * Shared application shell for every authenticated page.
 *
 * The sidebar is role-aware, so this component is effectively the UI boundary
 * for "who can navigate where" once the session has already been validated on
 * the server.
 */
/** Navigation icon for the main schedule workspace. */
function ScheduleIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M6 4v4M18 4v4M4 10h16M6 14h4M6 18h4M14 14h4M14 18h4" />
      <rect x="4" y="6" width="16" height="14" rx="2" />
    </svg>
  );
}

/** Navigation icon for shift-pattern management. */
function PatternsIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 7h16M4 12h10M4 17h6M17 10l3 2-3 2" />
    </svg>
  );
}

/** Navigation icon for the competencies reference page. */
function CompetenciesIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M7 7h10v10H7zM4 12h3M17 12h3M12 4v3M12 17v3" />
    </svg>
  );
}

/** Navigation icon for time-code reference data. */
function TimeCodesIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 7v5l3 2M12 4a8 8 0 1 1 0 16a8 8 0 0 1 0-16Z" />
    </svg>
  );
}

/** Navigation icon for overtime review and claiming. */
function OvertimeIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M13 3L5 14h5l-1 7l8-11h-5l1-7Z" />
    </svg>
  );
}

/** Navigation icon for the personnel workspace. */
function PersonnelIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 12a3 3 0 1 0 0-6a3 3 0 0 0 0 6ZM6 19a6 6 0 0 1 12 0" />
    </svg>
  );
}

/** Navigation icon for the admin metrics dashboard. */
function MetricsIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M5 19V9M12 19V5M19 19v-7" />
      <path d="M4 19h16" />
    </svg>
  );
}

/** Navigation icon for the worker self-service profile page. */
function ProfileIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 5.25a3.75 3.75 0 1 1 0 7.5a3.75 3.75 0 0 1 0-7.5Z" />
      <path d="M4.5 19.25a7.5 7.5 0 0 1 15 0" />
    </svg>
  );
}

/** Navigation icon for the mutual shift swap workflow. */
function MutualsIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M7.5 7.5a2.25 2.25 0 1 0 0 4.5a2.25 2.25 0 0 0 0-4.5Z" />
      <path d="M16.5 7.5a2.25 2.25 0 1 0 0 4.5a2.25 2.25 0 0 0 0-4.5Z" />
      <path d="M4.5 18a4.5 4.5 0 0 1 6-4.243A4.5 4.5 0 0 1 13.5 18" />
      <path d="M10.5 18a4.5 4.5 0 0 1 9 0" />
    </svg>
  );
}

/** Toggle icon that visually flips when the sidebar is collapsed. */
function SidebarToggleIcon({ collapsed }: { collapsed: boolean }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path
        d="M8.25 8.25L4.5 12m0 0l3.75 3.75M4.5 12h10.5M13.5 5.25h4.125c.621 0 1.125.504 1.125 1.125v11.25c0 .621-.504 1.125-1.125 1.125H13.5"
        transform={collapsed ? "translate(24 24) rotate(180)" : undefined}
      />
    </svg>
  );
}

/** Hamburger-style button used to reveal the navigation drawer on phones. */
function MobileMenuIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M5 7h14M5 12h14M5 17h14" />
    </svg>
  );
}

/** Bell icon used by the bottom notification launcher. */
function NotificationsIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M18 9a6 6 0 1 0-12 0c0 7-3 7-3 8h18c0-1-3-1-3-8Z" />
      <path d="M10 21h4" />
    </svg>
  );
}

/** Responsive shell with a collapsible toolbar and role-scoped nav. */
type NotificationsNavLinkProps = {
  pathname: string;
  onNavigate: (event: React.MouseEvent<HTMLAnchorElement>, href: string) => void;
};

/**
 * The bell, rendered from a count the sidebar may not have yet.
 *
 * Split out so the shell can paint before the count arrives: the fallback is
 * this same link with no badge, which is also what someone with nothing unread
 * sees, so the streamed version never rearranges the nav.
 */
function NotificationsNavLink({
  unreadCount,
  pathname,
  onNavigate,
}: NotificationsNavLinkProps & { unreadCount: number }) {
  return (
    <div className="workspace-nav-notifications">
      <Link
        href="/notifications"
        prefetch={false}
        className={`workspace-nav-link ${pathname === "/notifications" ? "workspace-nav-link--active" : ""}`}
        title="Notifications"
        aria-current={pathname === "/notifications" ? "page" : undefined}
        aria-label={unreadCount > 0 ? `Notifications, ${unreadCount} unread` : "Notifications"}
        onClick={(event) => onNavigate(event, "/notifications")}
      >
        <span className="workspace-nav-icon">
          <NotificationsIcon />
        </span>
        <strong>Notifications</strong>
        {/* The count is already in the link's accessible name, so the badge
            itself is decoration and must not be announced twice. */}
        {unreadCount > 0 ? (
          <span className="workspace-notifications__badge" aria-hidden="true">
            {unreadCount > 49 ? "49+" : unreadCount}
          </span>
        ) : null}
      </Link>
    </div>
  );
}

function StreamedNotificationsNavLink({
  countPromise,
  ...linkProps
}: NotificationsNavLinkProps & { countPromise: Promise<number> }) {
  return <NotificationsNavLink unreadCount={use(countPromise)} {...linkProps} />;
}

function StreamedAdminScope({ scopePromise }: { scopePromise: Promise<AdminScopePayload | null> }) {
  const router = useRouter();
  const [isAdminScopeCollapsed, setIsAdminScopeCollapsed] = useState(true);
  const [isUpdatingScope, startScopeTransition] = useTransition();
  const adminScope = use(scopePromise);
  if (!adminScope) return null;

  const filteredBusinessAreas = adminScope.businessAreas.filter((area) => area.siteId === adminScope.activeSiteId);
  function updateScope(siteId: string | null, businessAreaId: string | null) {
    teamPreviewCache.clear();
    startScopeTransition(async () => {
      const result = await setAdminViewingScope({ siteId, businessAreaId });
      if (result.ok) router.refresh();
    });
  }

  return (
    <section
      className={`workspace-admin-scope ${
        isAdminScopeCollapsed ? "workspace-admin-scope--collapsed" : ""
      }`}
      aria-label="Admin view scope"
    >
      <button
        type="button"
        className="workspace-admin-scope__toggle"
        onClick={() => setIsAdminScopeCollapsed((current) => !current)}
        aria-expanded={!isAdminScopeCollapsed}
      >
        <span className="workspace-admin-scope__heading">
          <strong>Viewing Context</strong>
          <span>{adminScope.companyName}</span>
        </span>
        <span className="workspace-admin-scope__chevron" aria-hidden="true">
          <svg viewBox="0 0 24 24">
            <path d="M6 9l6 6l6-6" />
          </svg>
        </span>
      </button>

      {!isAdminScopeCollapsed ? (
        <div className="workspace-admin-scope__fields">
          <Select
            label="Site"
            fieldClassName="workspace-admin-scope__field"
            value={adminScope.activeSiteId ?? ""}
            onChange={(event) => updateScope(event.target.value || null, null)}
            disabled={isUpdatingScope}
          >
            <option value="">All sites</option>
            {adminScope.sites.map((site) => (
              <option key={site.id} value={site.id}>
                {site.name}
              </option>
            ))}
          </Select>

          <Select
            label="Business Area"
            fieldClassName="workspace-admin-scope__field"
            value={adminScope.activeBusinessAreaId ?? ""}
            onChange={(event) => updateScope(adminScope.activeSiteId, event.target.value || null)}
            disabled={isUpdatingScope || !adminScope.activeSiteId}
          >
            <option value="">{adminScope.activeSiteId ? "All business areas" : "Select a site first"}</option>
            {filteredBusinessAreas.map((businessArea) => (
              <option key={businessArea.id} value={businessArea.id}>
                {businessArea.name}
              </option>
            ))}
          </Select>
        </div>
      ) : null}
    </section>
  );
}

export function WorkspaceShell({
  children,
  viewer,
  adminScopePromise,
  unreadCountPromise = Promise.resolve(0),
}: {
  children: React.ReactNode;
  viewer: AppSession;
  adminScopePromise?: Promise<AdminScopePayload | null>;
  /** Unresolved on purpose: the chrome renders while the count is still in flight. */
  unreadCountPromise?: Promise<number>;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  useNavigationHistory(viewer.role);
  const audience = teamPreviewAudience(viewer);
  const fallbackTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    teamPreviewCache.retainOnly(audience);
    return () => window.clearTimeout(fallbackTimer.current);
  }, [audience, pathname]);
  /**
   * The sidebar remembers the user's last choice so a page navigation does not
   * feel like the app is fighting their layout preference.
   */
  const [isCollapsed, setIsCollapsed] = useState(false);
  const [isMobileSidebarMode, setIsMobileSidebarMode] = useState(false);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState(false);
  /** null until the first viewport measurement, so mount counts as a change. */
  const wasMobileSidebarModeRef = useRef<boolean | null>(null);
  const navigationGuardRef = useRef<WorkspaceNavigationGuard | null>(null);
  const setNavigationGuard = useCallback<WorkspaceNavigationGuardSetter>((guard) => {
    navigationGuardRef.current = guard;
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    const updateSidebarMode = () => {
      const nextIsMobileSidebarMode = window.innerWidth < MOBILE_SIDEBAR_MAX_WIDTH;
      const nextIsCollapsed = resolveSidebarCollapseForViewport({
        isMobileSidebarMode: nextIsMobileSidebarMode,
        wasMobileSidebarMode: wasMobileSidebarModeRef.current,
        // Read per call. Reading once when the effect mounts goes stale the
        // moment the user toggles the sidebar, and every later resize would
        // restore — and re-persist — the preference they just replaced.
        storedPreference: window.localStorage.getItem(SIDEBAR_COLLAPSE_STORAGE_KEY),
      });

      wasMobileSidebarModeRef.current = nextIsMobileSidebarMode;
      setIsMobileSidebarMode(nextIsMobileSidebarMode);
      setIsMobileSidebarOpen(false);

      if (nextIsCollapsed !== null) {
        setIsCollapsed(nextIsCollapsed);
      }
    };

    updateSidebarMode();
    window.addEventListener("resize", updateSidebarMode);

    return () => {
      window.removeEventListener("resize", updateSidebarMode);
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") {
      return;
    }

    // Guard on the ref, not the state. Both isCollapsed and isMobileSidebarMode
    // start false, and within the mount commit the viewport effect has already
    // measured while this effect still sees the stale state — so on a phone
    // this would write "false" over a stored "true" and lose the desktop
    // preference. null means not measured yet, true means mobile; only a
    // measured desktop viewport may persist.
    if (isMobileSidebarMode || wasMobileSidebarModeRef.current !== false) {
      return;
    }

    window.localStorage.setItem(
      SIDEBAR_COLLAPSE_STORAGE_KEY,
      serializeSidebarCollapsePreference(isCollapsed),
    );
  }, [isCollapsed, isMobileSidebarMode]);

  /**
   * Hands the pre-paint attribute (set by the inline script in app/layout.tsx)
   * back to React once it owns the state, so expanding takes effect
   * immediately instead of fighting the stamped value.
   */
  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }

    document.documentElement.dataset.sidebarCollapsed = String(
      isCollapsed && !isMobileSidebarMode,
    );
  }, [isCollapsed, isMobileSidebarMode]);

  useEffect(() => {
    if (!isMobileSidebarMode) {
      return;
    }

    setIsMobileSidebarOpen(false);
  }, [pathname, isMobileSidebarMode]);

  /**
   * Navigation is derived directly from the resolved app role so page
   * visibility stays centralized here instead of being scattered through the UI.
   */
  const navItems =
    viewer.role === "admin"
      ? [
          { href: "/schedule", label: "Schedule", icon: <ScheduleIcon /> },
          { href: "/overtime", label: "Overtime", icon: <OvertimeIcon /> },
          { href: "/mutuals", label: "Mutuals", icon: <MutualsIcon /> },
          { href: "/personnel", label: "Personnel", icon: <PersonnelIcon /> },
          { href: "/schedules", label: "Shifts", icon: <PatternsIcon /> },
          { href: "/competencies", label: "Competencies", icon: <CompetenciesIcon /> },
          { href: "/time-codes", label: "Time Codes", icon: <TimeCodesIcon /> },
          { href: "/metrics", label: "Metrics", icon: <MetricsIcon /> },
          { href: "/profile", label: "My Profile", icon: <ProfileIcon /> },
        ]
      : viewer.role === "leader"
      ? [
          { href: "/schedule", label: "Schedule", icon: <ScheduleIcon /> },
          { href: "/overtime", label: "Overtime", icon: <OvertimeIcon /> },
          { href: "/mutuals", label: "Mutuals", icon: <MutualsIcon /> },
          { href: "/personnel", label: "Personnel", icon: <PersonnelIcon /> },
          { href: "/metrics", label: "Metrics", icon: <MetricsIcon /> },
          { href: "/profile", label: "My Profile", icon: <ProfileIcon /> },
        ]
      : [
          { href: "/schedule", label: "Schedule", icon: <ScheduleIcon /> },
          { href: "/overtime", label: "Overtime", icon: <OvertimeIcon /> },
          { href: "/mutuals", label: "Mutuals", icon: <MutualsIcon /> },
          { href: "/profile", label: "My Profile", icon: <ProfileIcon /> },
        ];

  const currentMonthKey = useMemo(() => getCurrentMonthKey(), []);
  const selectedMonth = searchParams.get("month");
  const viewerInitials = useMemo(() => deriveInitials(viewer.displayName), [viewer.displayName]);

  const handleNavLinkNavigate = async (event: MouseEvent<HTMLAnchorElement>, href: string) => {
    setIsMobileSidebarOpen(false);

    const isPlainPrimaryClick =
      event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
    if (!isPlainPrimaryClick) return;

    window.clearTimeout(fallbackTimer.current);
    const tap = navigationTime();
    const guard = navigationGuardRef.current;
    if (guard) {
      event.preventDefault();
      try {
        if (!(await guard(href))) return;
      } catch (error) {
        console.error("Workspace navigation guard failed", error);
        return;
      }
    }

    // A document load drops the tab's preview. Only opt into client routing
    // while carrying a Team view away or returning to that exact month.
    const snapshot = teamPreviewCache.read(audience)?.snapshot;
    const toSchedule = shouldUseDocumentNavigation(href);
    const returning = pathname !== "/schedule" ? teamReturnHref(href, snapshot, selectedMonth) : null;
    const target = returning ?? href;
    const ordinarilyHard = isMobileSidebarMode || isCollapsed || toSchedule;
    const preservePreview = toSchedule ? !!returning : pathname === "/schedule" && !!snapshot;
    const documentLoad = ordinarilyHard && !preservePreview;
    beginNavigation(target, "sidebar", documentLoad, tap);

    if (documentLoad) {
      event.preventDefault();
      window.location.assign(target);
      return;
    }

    if (ordinarilyHard && pathname !== getWorkspaceRoutePath(target)) {
      // Recover a stuck soft navigation, never restart a streaming board.
      const from = window.location.href;
      fallbackTimer.current = window.setTimeout(() => {
        if (window.location.href === from) window.location.assign(target);
      }, 12_000);
    }

    if (guard || returning) {
      event.preventDefault();
      router.push(target);
    }
  };

  const notificationsLinkProps = {
    pathname,
    onNavigate: handleNavLinkNavigate,
  };
  const notificationsNavItem = (
    <Suspense fallback={<NotificationsNavLink unreadCount={0} {...notificationsLinkProps} />}>
      <StreamedNotificationsNavLink countPromise={unreadCountPromise} {...notificationsLinkProps} />
    </Suspense>
  );

  return (
    <WorkspaceNavigationGuardContext.Provider value={setNavigationGuard}>
      <div className="shell">
        <section
          className={`workspace-frame ${isCollapsed ? "workspace-frame--collapsed" : ""} ${
            isMobileSidebarMode ? "workspace-frame--mobile" : ""
          }`}
        >
          <aside
            className={`workspace-sidebar ${isCollapsed ? "workspace-sidebar--collapsed" : ""} ${
              isMobileSidebarMode ? "workspace-sidebar--mobile" : ""
            } ${isMobileSidebarOpen ? "workspace-sidebar--mobile-open" : ""}`}
          >
          <div className="workspace-brand-row">
            <div className="workspace-brand">
              <BrandLockup size="compact" />
              <span>{viewer.role === "admin" ? "Administrator" : viewer.displayName}</span>
            </div>
            {!isMobileSidebarMode ? (
              <IconButton
                className="sidebar-toggle"
                onClick={() => setIsCollapsed((current) => !current)}
                label={isCollapsed ? "Expand toolbar" : "Collapse toolbar"}
                aria-pressed={isCollapsed}
                size="sm"
                icon={<SidebarToggleIcon collapsed={isCollapsed} />}
              />
            ) : null}
          </div>

          <nav id="workspace-primary-navigation" className="workspace-nav" aria-label="Primary">
            {navItems.map((item) => {
              const { navigationHref } = resolveWorkspaceRouteTargets({
                href: item.href,
                fallbackMonth: currentMonthKey,
                selectedMonth,
              });

              return (
                <NavLink
                  key={item.href}
                  href={navigationHref}
                  activeHref={item.href}
                  label={item.label}
                  icon={item.icon}
                  canPrefetch={!isCollapsed && !isMobileSidebarMode}
                  onNavigate={handleNavLinkNavigate}
                />
              );
            })}
            {notificationsNavItem}
          </nav>

          <div className="workspace-sidebar-bottom">
            {viewer.role === "admin" && adminScopePromise ? (
              <Suspense fallback={null}>
                <StreamedAdminScope scopePromise={adminScopePromise} />
              </Suspense>
            ) : null}

            <form action={signOut} onSubmit={teamPreviewCache.clear} className="workspace-session">
              <div className="workspace-session__identity">
                {viewerInitials ? (
                  <span className="workspace-session__avatar" aria-hidden="true">
                    {viewerInitials}
                  </span>
                ) : null}
                <div className="workspace-session__meta">
                  <strong>{viewer.displayName}</strong>
                  <span>{viewer.role}</span>
                </div>
              </div>
              <Button
                type="submit"
                variant="secondary"
                size="sm"
                fullWidth
                className="workspace-session__signout"
              >
                Sign out
              </Button>
            </form>
          </div>
        </aside>

        {isMobileSidebarMode && isMobileSidebarOpen ? (
          <button
            type="button"
            className="workspace-mobile-backdrop"
            aria-label="Close navigation menu"
            onClick={() => setIsMobileSidebarOpen(false)}
          />
        ) : null}

        <main className="workspace-content">
          {isMobileSidebarMode ? (
            <div className="workspace-mobile-toolbar">
              <Button
                variant="secondary"
                className="workspace-mobile-toggle"
                onClick={() => setIsMobileSidebarOpen((current) => !current)}
                aria-expanded={isMobileSidebarOpen}
                aria-controls="workspace-primary-navigation"
              >
                <MobileMenuIcon />
                Menu
              </Button>
            </div>
          ) : null}

          <PerformanceRole.Provider value={viewer.role}>
            <WorkspaceMilestone key={pathname + (searchParams.get("month") ?? "")} stage="shell" />
            {children}
          </PerformanceRole.Provider>
        </main>
      </section>
      </div>
    </WorkspaceNavigationGuardContext.Provider>
  );
}
