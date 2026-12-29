import * as SecureStore from "expo-secure-store";
import type { MobileSchedule } from "../lib/mobile-calendar";
import type { MobileMutualChange, MobileMutuals } from "../lib/mobile-mutuals";
import type { MailCategory, MobileInbox, NotificationChange } from "../lib/mobile-notifications";
import type { MobileOvertime, MobileOvertimeChange } from "../lib/mobile-overtime";

const storageKey = "schwifty.mobile.session.v1";
const configured = (process.env.EXPO_PUBLIC_API_URL ?? "https://getschwifty.app").trim().replace(/\/+$/, "");
const origin = configured && (/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(configured) ||
  (__DEV__ && /^http:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2):\d+$/.test(configured)))
  ? configured : null;
export const hasApi = Boolean(origin);

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function request(path: string, options: RequestInit, controller = new AbortController()) {
  if (!origin) throw new ApiError("The Schwifty server address is not configured.", 0);
  const timeout = setTimeout(() => controller.abort(), 20_000);
  try {
    const response = await fetch(origin + "/api/mobile/" + path, {
      ...options, signal: controller.signal, credentials: "omit", redirect: "error",
    });
    if (!response.headers.get("content-type")?.includes("application/json")) {
      if (__DEV__ && response.status === 404) {
        throw new ApiError("This server is missing the " + path.split("?")[0] +
          " API. Start Expo Go with npm run start:live from the mobile folder.", 404);
      }
      throw new ApiError("The Schwifty mobile service isn't available at this address.", 0);
    }
    const data = await response.json();
    if (!response.ok) throw new ApiError(data?.error ?? "Please try again.", response.status);
    return data;
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError("Can't reach Schwifty. Check your connection and try again.", 0);
  } finally {
    clearTimeout(timeout);
  }
}

export async function restoreSession(): Promise<string | null> {
  const saved = await SecureStore.getItemAsync(storageKey);
  if (!saved || !origin) return null;
  const session = JSON.parse(saved);
  if (session.origin !== origin || !(Date.parse(session.expiresAt) > Date.now())) return null;
  return typeof session.token === "string" ? session.token : null;
}

export function forgetSession() {
  return SecureStore.deleteItemAsync(storageKey);
}

export async function login(email: string, password: string): Promise<string> {
  const { token, expiresAt } = await request("session", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: email.trim(), password }),
  });
  if (!token || !(Date.parse(expiresAt) > Date.now())) throw new ApiError("Sign-in failed. Please try again.", 0);
  try {
    await SecureStore.setItemAsync(storageKey, JSON.stringify({ token, expiresAt, origin }), {
      keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    });
  } catch {
    void revokeSession(token).catch(() => {});
    throw new ApiError("Unable to save your session securely. Unlock your device and try again.", 0);
  }
  return token;
}

export async function revokeSession(token: string) {
  await request("session", { method: "DELETE", headers: { Authorization: "Bearer " + token } });
}

export async function loadWeek(token: string, start: string, controller: AbortController, teamId: string | null): Promise<MobileSchedule> {
  const path = "schedule?week=" + start + (teamId ? "&team=" + encodeURIComponent(teamId) : "");
  const data = await request(path, {
    headers: { Authorization: "Bearer " + token },
  }, controller);
  if (data?.weekStart !== start || (teamId && data.teamId !== teamId) || !Array.isArray(data.roster) ||
      (data.personal !== null && data.personal?.length !== 21)) {
    throw new ApiError("Your schedule could not be loaded. Please try again.", 0);
  }
  return data;
}

export async function loadOvertime(token: string, month: string | undefined, controller: AbortController): Promise<MobileOvertime> {
  const data = await request(month ? "overtime?month=" + encodeURIComponent(month) : "overtime", {
    headers: { Authorization: "Bearer " + token },
  }, controller);
  if (!Array.isArray(data?.months) || !data.months.includes(data.month) ||
      !Array.isArray(data.available) || !Array.isArray(data.claims)) {
    throw new ApiError("Your overtime could not be loaded.", 0);
  }
  return data;
}

export async function changeOvertime(token: string, change: MobileOvertimeChange) {
  const data = await request("overtime", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(change),
  });
  if (data?.ok !== true) throw new ApiError("Unable to confirm the change.", 0);
}

export async function loadMutuals(token: string, year: string, controller: AbortController): Promise<MobileMutuals> {
  const data = await request("mutuals?year=" + encodeURIComponent(year), {
    headers: { Authorization: "Bearer " + token },
  }, controller);
  if (data?.year !== year || !Array.isArray(data.posts) || !Array.isArray(data.swaps)) {
    throw new ApiError("Your mutuals could not be loaded.", 0);
  }
  return data;
}

export async function changeMutual(token: string, change: MobileMutualChange): Promise<string> {
  const data = await request("mutuals", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(change),
  });
  if (data?.ok !== true) throw new ApiError("Unable to confirm the change.", 0);
  return data.message;
}

function notificationRequest(token: string, view: string, controller: AbortController) {
  return request("notifications?view=" + view, { headers: { Authorization: "Bearer " + token } }, controller);
}

export async function loadUnreadCount(token: string, controller: AbortController): Promise<number> {
  const data = await notificationRequest(token, "count", controller);
  if (!Number.isInteger(data?.unread)) throw new ApiError("Unable to load unread count.", 0);
  return data.unread;
}

export async function loadInbox(token: string, unreadOnly: boolean, controller: AbortController): Promise<MobileInbox> {
  const data = await notificationRequest(token, unreadOnly ? "unread" : "all", controller);
  if (!Array.isArray(data?.items) || !Number.isInteger(data.unread)) {
    throw new ApiError("Unable to load notifications.", 0);
  }
  return data;
}

export async function loadEmailPreferences(token: string, controller: AbortController): Promise<MailCategory[]> {
  const data = await notificationRequest(token, "settings", controller);
  if (!Array.isArray(data?.subscriptions)) throw new ApiError("Unable to load email preferences.", 0);
  return data.subscriptions;
}

export async function changeNotification(token: string, change: NotificationChange) {
  const data = await request("notifications", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(change),
  });
  if (data?.ok !== true) throw new ApiError("Unable to save the change.", 0);
}

export async function loadPushRegistration(token: string): Promise<{ enabled: boolean; available: boolean }> {
  const data = await request("push", { headers: { Authorization: "Bearer " + token } });
  if (typeof data?.enabled !== "boolean" || typeof data.available !== "boolean") {
    throw new ApiError("Unable to check device registration.", 0);
  }
  return data;
}

export async function setPushRegistration(token: string, deviceToken: string | null) {
  const data = await request("push", {
    method: deviceToken ? "POST" : "DELETE",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: deviceToken ? JSON.stringify({ token: deviceToken }) : undefined,
  });
  if (data?.enabled !== !!deviceToken) throw new ApiError("Unable to confirm device registration.", 0);
}
