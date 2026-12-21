import type { MobileInbox, NotificationChange } from "../lib/mobile-notifications";
import { groupNotificationsByAge } from "../lib/notifications";
import { siteToday } from "../lib/mobile-calendar";

export type InboxAction = Exclude<NotificationChange, { action: "subscribe" }>;

export function updateInbox(inbox: MobileInbox, change: InboxAction, now: string): MobileInbox {
  let unread = inbox.unread;
  const items = inbox.items.flatMap(item => {
    if (change.action !== "readAll" && change.id !== item.id) return [item];
    if (!item.readAt) unread--;
    if (change.action === "dismiss") return [];
    return [item.readAt ? item : { ...item, readAt: now }];
  });
  return { ...inbox, items, unread: change.action === "readAll" ? 0 : Math.max(0, unread) };
}

export function inboxSections(inbox: MobileInbox, unreadOnly: boolean, today: string) {
  const rows = unreadOnly ? inbox.items.filter(item => !item.readAt) : inbox.items;
  // Group by site day, not the UTC date prefix of a late-evening notification.
  return groupNotificationsByAge(rows.map(item => ({
    item, createdAt: siteToday(new Date(item.createdAt)),
  })), today).map(group => ({
    key: group.key, title: group.label, data: group.items.map(row => row.item),
  }));
}
