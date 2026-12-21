import { revalidatePath } from "next/cache";
import { applySessionScope, countUnreadNotificationsForViewer, readNotificationEmailSubscriptions } from "@/lib/data";
import { mobileInbox } from "@/lib/mobile-inbox";
import type { NotificationChange } from "@/lib/mobile-notifications";
import { buildSubscriptionKey } from "@/lib/notification-email";
import { setNotificationEmailPreferenceForSession } from "@/lib/notification-preferences";
import { EMAILED_NOTIFICATION_TYPES } from "@/lib/notifications";
import { getSupabaseAdminClient } from "@/lib/supabase";
import { requireMobileSession } from "../auth";
import { reply, unavailable } from "../http";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const session = await requireMobileSession(request);
    if (session instanceof Response) return session;
    if (!session.companyId) return unavailable();
    const view = new URL(request.url).searchParams.get("view") ?? "all";
    if (view === "count") {
      return reply({ unread: await countUnreadNotificationsForViewer(session, { throwOnError: true }) });
    }
    if (view === "settings") {
      const id = session.employeeId;
      if (!id) return reply({ linked: false, subscriptions: [] });
      const result = await readNotificationEmailSubscriptions([id]);
      if (!result.ok) return unavailable();
      const subscriptions = EMAILED_NOTIFICATION_TYPES.map(type => type.value)
        .filter(category => result.subscribed.has(buildSubscriptionKey(id, category)));
      return reply({ linked: true, subscriptions });
    }
    if (view !== "all" && view !== "unread") return reply({ error: "Invalid inbox view." }, 400);
    return reply(await mobileInbox(session, view === "unread"));
  } catch {
    return unavailable();
  }
}

function validChange(value: unknown): value is NotificationChange {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { action, category, enabled, id } = value as Record<string, unknown>;
  const size = Object.keys(value).length;
  if (action === "subscribe") {
    return size === 3 && typeof enabled === "boolean" && EMAILED_NOTIFICATION_TYPES.some(type => type.value === category);
  }
  if (action === "readAll") return size === 1;
  return (action === "read" || action === "dismiss") && size === 2 &&
    typeof id === "string" && !!id.trim() && id.length <= 512;
}

export async function POST(request: Request) {
  try {
    const session = await requireMobileSession(request);
    if (session instanceof Response) return session;
    if (!session.companyId || !session.employeeId) return reply({ error: "No linked employee." }, 403);
    const change: unknown = await request.json().catch(() => null);
    if (!validChange(change)) return reply({ error: "Invalid notification request." }, 400);
    if (change.action === "subscribe") {
      const result = await setNotificationEmailPreferenceForSession(session, {
        notificationType: change.category, subscribed: change.enabled,
      });
      return result.ok ? reply({ ok: true }) : unavailable();
    }

    const db = getSupabaseAdminClient();
    if (!db) return unavailable();
    const now = new Date().toISOString();
    const values = change.action === "dismiss" ? { dismissed_at: now } : { read_at: now };
    let query = db.from("notifications").update(values).eq("recipient_employee_id", session.employeeId)
      .is("dismissed_at", null).is("resolved_at", null);
    if (change.action !== "readAll") query = query.eq("id", change.id);
    if (change.action !== "dismiss") query = query.is("read_at", null);
    const { error } = await applySessionScope(query, session);
    if (error) return unavailable();
    revalidatePath("/notifications");
    return reply({ ok: true });
  } catch {
    return unavailable();
  }
}
