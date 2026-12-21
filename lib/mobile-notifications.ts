import type { AppNotification } from "./types";
import type { EMAILED_NOTIFICATION_TYPES } from "./notifications";

export type MailCategory = (typeof EMAILED_NOTIFICATION_TYPES)[number]["value"];
export type NotificationChange =
  | { action: "read" | "dismiss"; id: string }
  | { action: "readAll" }
  | { action: "subscribe"; category: MailCategory; enabled: boolean };

export type NotificationDestination =
  | { tab: "Schedule"; date: string }
  | { tab: "Overtime"; month: string }
  | { tab: "Mutuals"; year: string; postingId?: string };

export type NotificationDetail =
  | { kind: "overtime"; dates: string[]; shiftKind: "DAY" | "NIGHT"; team: string; code: string }
  | { kind: "mutual"; names: string; dates: string[]; offered: string[] }
  | { kind: "loan"; date: string; team: string; count: number; code?: string };

export type MobileNotification = Pick<AppNotification, "id" | "type" | "title" | "body" | "createdAt" | "readAt"> & {
  destination: NotificationDestination | null;
  detail?: NotificationDetail;
};

export type MobileInbox = {
  linked: boolean;
  unread: number;
  items: MobileNotification[];
};
