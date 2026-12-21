import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import type { MailCategory } from "../lib/mobile-notifications";
import { EMAILED_NOTIFICATION_TYPES } from "../lib/notifications";
import { ApiError, changeNotification, loadEmailPreferences } from "./api";
import { BoardSheet } from "./BoardSheet";
import { useColors } from "./theme";

export function NotificationSettings({ token, onClose, onExpired }: {
  token: string; onClose: () => void; onExpired: () => void;
}) {
  const colors = useColors();
  const [subscriptions, setSubscriptions] = useState<MailCategory[]>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const writing = useRef(false);
  const expire = useEffectEvent(onExpired);

  useEffect(() => {
    const controller = new AbortController();
    let current = true;
    setError("");
    loadEmailPreferences(token, controller).then(data => {
      if (current) setSubscriptions(data);
    }).catch(cause => {
      if (!current) return;
      if (cause instanceof ApiError && cause.status === 401) return expire();
      setError("Could not load email preferences.");
    });
    return () => {
      current = false;
      controller.abort();
    };
  }, [token, attempt]);

  async function toggle(category: MailCategory, enabled: boolean) {
    if (writing.current || !subscriptions) return;
    writing.current = true;
    setSaving(true);
    setError("");
    setSubscriptions(enabled ? [...subscriptions, category] : subscriptions.filter(type => type !== category));
    try {
      await changeNotification(token, { action: "subscribe", category, enabled });
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) return onExpired();
      setSubscriptions(undefined);
      setError("Could not confirm your email preferences.");
    } finally {
      writing.current = false;
      setSaving(false);
    }
  }

  return (
    <BoardSheet title="Notification settings" onClose={() => { if (!saving) onClose(); }}>
      <ScrollView contentContainerStyle={s.content}>
        <Text style={[s.heading, { color: colors.ink }]}>Email alerts</Text>
        <Text style={[s.detail, { color: colors.muted }]}>
          These preferences also apply on the website. Turning email off keeps notifications in your inbox.
        </Text>
        {!!error && <Pressable accessibilityRole="button" onPress={() => setAttempt(n => n + 1)}>
          <Text accessibilityRole="alert" style={[s.label, { color: colors.accent }]}>{error} Retry</Text>
        </Pressable>}
        {!error && !subscriptions && <ActivityIndicator color={colors.accent} />}
        {subscriptions && EMAILED_NOTIFICATION_TYPES.map(type => (
          <View key={type.value} style={[s.setting, { borderTopColor: colors.line }]}>
            <View style={s.text}>
              <Text style={[s.label, { color: colors.ink }]}>{type.label}</Text>
              <Text style={[s.detail, { color: colors.muted }]}>{type.description}</Text>
            </View>
            <Switch accessibilityLabel={type.label} value={subscriptions.includes(type.value)} disabled={saving}
              trackColor={{ true: colors.keyline }} onValueChange={value => void toggle(type.value, value)} />
          </View>
        ))}
        {saving && <Text accessibilityRole="alert" style={[s.detail, { color: colors.muted }]}>Saving...</Text>}
      </ScrollView>
    </BoardSheet>
  );
}

const s = StyleSheet.create({
  content: { gap: 12, paddingBottom: 14 },
  heading: { fontSize: 19, fontWeight: "700" },
  setting: { flexDirection: "row", gap: 12, alignItems: "center", borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 14 },
  text: { flex: 1, gap: 4 },
  label: { fontSize: 16, fontWeight: "700" },
  detail: { fontSize: 15, lineHeight: 21 },
});
