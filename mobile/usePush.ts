import { isRunningInExpoGo } from "expo";
import Constants from "expo-constants";
import type { DevicePushToken, NotificationResponse } from "expo-notifications";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { AppState, Platform } from "react-native";
import { ApiError, loadPushRegistration, setPushRegistration } from "./api";

// Import only in a native build. Expo Go must still support the normal inbox.
const projectId = Constants.expoConfig?.extra?.eas?.projectId ?? Constants.easConfig?.projectId;
const supported = !isRunningInExpoGo() && !!projectId;
const native = supported ? import("expo-notifications").catch(() => null) : null;
const unavailable = "Push alerts require a Schwifty device build, not Expo Go.";

// Also try to stop delivery locally if sign-out can't reach the server.
export async function clearDeviceAlerts() {
  const notifications = await native;
  if (!notifications) return;
  notifications.clearLastNotificationResponse();
  await Promise.allSettled([
    notifications.dismissAllNotificationsAsync(),
    notifications.unregisterForNotificationsAsync(),
  ]);
}

async function deviceToken(devicePushToken?: DevicePushToken) {
  const notifications = await native;
  if (!notifications) throw new Error(unavailable);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      notifications.getExpoPushTokenAsync({ projectId, devicePushToken }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Device registration timed out.")), 15000);
      }),
    ]);
    return result.data;
  } finally {
    clearTimeout(timer);
  }
}

type Status = {
  enabled: boolean; busy: boolean; blocked?: boolean; unavailable?: string; error?: string;
};

export type PushControls = Status & {
  toggle: (enabled: boolean) => void;
  retry: () => void;
};

export function usePush(token: string | null, onReceived: () => void, onOpen: () => void, onExpired: () => void): PushControls {
  const [status, setStatus] = useState<Status>({ enabled: false, busy: supported, unavailable: supported ? undefined : unavailable });
  const active = useRef(false);
  const busy = useRef(false);
  const lastToken = useRef<string | null>(null);
  const received = useEffectEvent(onReceived);
  const open = useEffectEvent(onOpen);

  // Only an explicit switch change may prompt. Returning from Settings or a
  // token rotation must never subscribe a session that hasn't opted in.
  async function sync(intent?: boolean, rotated?: DevicePushToken) {
    if (!token || !native || busy.current || !active.current) return;
    busy.current = true;
    setStatus(current => ({ ...current, busy: true, error: undefined }));
    try {
      const notifications = await native;
      if (!notifications || !active.current) return;
      if (intent === false) {
        await setPushRegistration(token, null);
        lastToken.current = null;
        setStatus({ enabled: false, busy: false });
        return;
      }
      const registration = await loadPushRegistration(token);
      if (!active.current) return;
      if (!registration.available) {
        setStatus({ enabled: registration.enabled, busy: false, unavailable: "Push delivery is paused on the server." });
        return;
      }
      if (intent && Platform.OS === "android") {
        await notifications.setNotificationChannelAsync("schwifty-updates", {
          name: "Schwifty updates", importance: notifications.AndroidImportance.HIGH, sound: "default",
        });
      }
      let permission = await notifications.getPermissionsAsync();
      if (intent && !permission.granted && permission.canAskAgain) {
        permission = await notifications.requestPermissionsAsync();
      }
      if (!active.current) return;
      if (!permission.granted || (!registration.enabled && !intent)) {
        if (registration.enabled) await setPushRegistration(token, null);
        lastToken.current = null;
        setStatus({ enabled: false, busy: false, blocked: !permission.granted && !permission.canAskAgain });
        return;
      }
      if (!lastToken.current || rotated || intent) {
        const next = await deviceToken(rotated);
        if (!active.current) return;
        if (next !== lastToken.current || !registration.enabled) {
          await setPushRegistration(token, next);
          lastToken.current = next;
        }
      }
      setStatus({ enabled: true, busy: false });
    } catch (cause) {
      if (!active.current) return;
      if (cause instanceof ApiError && cause.status === 401) return onExpired();
      if (cause instanceof ApiError && cause.status === 403) {
        setStatus({ enabled: false, busy: false, unavailable: "Push alerts require a linked employee." });
        return;
      }
      setStatus(current => ({
        ...current, busy: false, error: "Couldn't confirm push settings. Check your connection and retry.",
      }));
    } finally {
      busy.current = false;
    }
  }

  const refresh = useEffectEvent((rotated?: DevicePushToken) => void sync(undefined, rotated));
  useEffect(() => {
    if (!native || !token) return;
    let cancelled = false;
    active.current = true;
    const listeners: Array<{ remove(): void }> = [];
    let opened: string | undefined;

    void native.then(notifications => {
      if (cancelled) return;
      if (!notifications) {
        setStatus({ enabled: false, busy: false, unavailable: "Push alerts are unavailable in this build." });
        return;
      }
      notifications.setNotificationHandler({
        handleNotification: async () => ({
          shouldShowBanner: true, shouldShowList: true, shouldPlaySound: true, shouldSetBadge: false,
        }),
      });

      const respond = (response: NotificationResponse | null) => {
        if (!response || response.actionIdentifier !== notifications.DEFAULT_ACTION_IDENTIFIER) return;
        const { identifier, content } = response.notification.request;
        if (content.data?.screen !== "inbox" || identifier === opened) return;
        opened = identifier;
        notifications.clearLastNotificationResponse();
        open();
      };
      listeners.push(
        { remove: () => notifications.setNotificationHandler(null) },
        notifications.addNotificationResponseReceivedListener(respond),
        notifications.addNotificationReceivedListener(() => received()),
        notifications.addPushTokenListener(token => refresh(token)),
        AppState.addEventListener("change", state => { if (state === "active") refresh(); }),
      );
      respond(notifications.getLastNotificationResponse());
      refresh();
    }).catch(() => {
      if (!cancelled) setStatus({ enabled: false, busy: false, unavailable: "Push alerts are unavailable in this build." });
    });

    return () => {
      cancelled = true;
      active.current = false;
      listeners.forEach(listener => listener.remove());
    };
  }, [token]);

  return { ...status, toggle: enabled => void sync(enabled), retry: () => void sync() };
}
