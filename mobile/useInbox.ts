import { useEffect, useEffectEvent, useRef, useState } from "react";
import { AppState } from "react-native";
import type { MobileInbox } from "../lib/mobile-notifications";
import { ApiError, changeNotification, loadInbox, loadUnreadCount } from "./api";
import { updateInbox, type InboxAction } from "./notification-view";

export function useInbox(token: string | null, active: boolean, onExpired: () => void) {
  const [data, setData] = useState<MobileInbox>();
  const [unread, setUnread] = useState(0);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const read = useRef<AbortController | null>(null);
  const writing = useRef(false);
  const mounted = useRef(false);

  async function refresh() {
    if (!token || writing.current) return;
    read.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    if (active) {
      setLoading(true);
      setError("");
    }
    try {
      if (active) {
        const result = await loadInbox(token, unreadOnly, controller);
        if (read.current !== controller) return;
        setData(result);
        setUnread(result.unread);
      } else {
        const count = await loadUnreadCount(token, controller);
        if (read.current === controller) setUnread(count);
      }
    } catch (cause) {
      if (read.current !== controller) return;
      if (cause instanceof ApiError && cause.status === 401) return onExpired();
      if (active) setError(cause instanceof ApiError ? cause.message : "Unable to load notifications.");
    } finally {
      if (read.current === controller) {
        read.current = null;
        setLoading(false);
      }
    }
  }

  const reload = useEffectEvent(() => void refresh());
  const loadView = useEffectEvent(() => {
    // Avoid a second count request when leaving the inbox.
    if (active || !data) void refresh();
  });
  useEffect(() => {
    mounted.current = true;
    const listener = AppState.addEventListener("change", state => {
      if (state === "active") reload();
    });
    return () => {
      mounted.current = false;
      listener.remove();
    };
  }, []);

  useEffect(() => {
    loadView();
    return () => {
      read.current?.abort();
      read.current = null;
    };
  }, [active, token, unreadOnly]);

  async function change(action: InboxAction) {
    if (!token || !data || writing.current) return;
    writing.current = true;
    read.current?.abort();
    read.current = null;
    setLoading(false);
    setSaving(true);
    setError("");
    const updated = updateInbox(data, action, new Date().toISOString());
    setData(updated);
    setUnread(updated.unread);
    try {
      await changeNotification(token, action);
    } catch (cause) {
      if (!mounted.current) return;
      if (cause instanceof ApiError && cause.status === 401) return onExpired();
      setData(data);
      setUnread(data.unread);
      setError("Couldn't confirm your change. Refresh to check your inbox.");
    } finally {
      writing.current = false;
      if (mounted.current) setSaving(false);
    }
  }

  function filter(next: boolean) {
    if (next === unreadOnly || writing.current) return;
    setData(undefined);
    setUnreadOnly(next);
  }

  return { data, unread, unreadOnly, filter, loading, saving, error, refresh, change };
}
