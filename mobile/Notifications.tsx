import Feather from "@expo/vector-icons/Feather";
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, SectionList, StyleSheet, Text, View } from "react-native";
import type { NotificationDestination } from "../lib/mobile-notifications";
import { BoardTabs, boardStyles } from "./Board";
import { NotificationCard } from "./NotificationCard";
import { NotificationSettings } from "./NotificationSettings";
import { inboxSections } from "./notification-view";
import { useColors } from "./theme";
import type { useInbox } from "./useInbox";
import type { PushControls } from "./usePush";

type Props = {
  token: string;
  today: string;
  inbox: ReturnType<typeof useInbox>;
  push: PushControls;
  navigate: (destination: NotificationDestination) => void;
  onExpired: () => void;
};

export function Notifications({ token, today, inbox, push, onExpired, navigate }: Props) {
  const [settings, setSettings] = useState(false);
  const [, tick] = useState(0);
  const now = new Date().toISOString();
  const colors = useColors();
  const { data, unread, unreadOnly, filter, saving, loading, change, refresh, error } = inbox;
  const sections = useMemo(() => data ? inboxSections(data, unreadOnly, today) : [], [data, unreadOnly, today]);

  useEffect(() => {
    const timer = setInterval(() => tick(n => n + 1), 60_000);
    return () => clearInterval(timer);
  }, []);

  return (
    <View style={s.container}>
      <View style={s.header}>
        <View style={boardStyles.row}>
          <Text accessibilityRole="header" adjustsFontSizeToFit numberOfLines={1}
            style={[boardStyles.title, { color: colors.ink }]}>Notifications</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="Notification settings"
            disabled={!data?.linked} onPress={() => setSettings(true)}
            style={({ pressed }) => [boardStyles.headerAction, { backgroundColor: colors.board.track },
              (pressed || !data?.linked) && boardStyles.pressed]}>
            <Feather name="settings" size={22} color={colors.ink} />
          </Pressable>
        </View>
        <BoardTabs labels={["All", unread ? "Unread (" + unread + ")" : "Unread"]} second={unreadOnly}
          disabled={saving} onChange={filter} />
        {!!error && <Pressable accessibilityRole="button" onPress={() => void refresh()} style={s.retry}>
          <Text accessibilityRole="alert" style={[s.action, { color: colors.accent }]}>{error} Retry</Text>
        </Pressable>}
      </View>
      {!data && !error && <ActivityIndicator color={colors.accent} />}
      {data && (
        <SectionList key={String(unreadOnly)} sections={sections} keyExtractor={item => item.id}
          contentContainerStyle={s.list} stickySectionHeadersEnabled={false} refreshing={loading}
          onRefresh={() => void refresh()}
          renderSectionHeader={({ section }) => (
            <View style={s.section}>
              <Text accessibilityRole="header" style={[s.sectionTitle, { color: colors.ink }]}>{section.title}</Text>
              {section === sections[0] && unread > 0 && <Pressable accessibilityRole="button" disabled={saving}
                onPress={() => void change({ action: "readAll" })}
                style={({ pressed }) => [s.mark, (pressed || saving) && boardStyles.pressed]}>
                <Text style={[s.action, { color: colors.accent }]}>Mark all as read</Text>
              </Pressable>}
            </View>
          )}
          renderItem={({ item }) => (
            <View style={s.card}>
              <NotificationCard item={item} now={now} disabled={saving} change={change} navigate={navigate} />
            </View>
          )}
          ListEmptyComponent={!error && !loading ? (
            <View style={s.empty}>
              <Feather name={unreadOnly ? "check-circle" : "bell"} size={28} color={colors.muted} />
              <Text style={[s.message, { color: colors.muted }]}>
                {!data.linked ? "Ask your leader to link your account to an employee to receive notifications."
                  : unreadOnly ? "You're all caught up." : "No notifications yet."}
              </Text>
            </View>
          ) : undefined} />
      )}
      {settings && <NotificationSettings token={token} push={push} onExpired={onExpired} onClose={() => setSettings(false)} />}
    </View>
  );
}

const s = StyleSheet.create({
  container: { flex: 1, width: "100%", maxWidth: 640, alignSelf: "center" },
  header: { paddingHorizontal: 20, paddingTop: 14, paddingBottom: 2 },
  list: { paddingHorizontal: 16, paddingBottom: 18, flexGrow: 1 },
  section: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", justifyContent: "space-between",
    minHeight: 36, paddingHorizontal: 4, marginBottom: 7 },
  sectionTitle: { fontSize: 21, fontWeight: "800", letterSpacing: -0.5 },
  mark: { minHeight: 44, justifyContent: "center" },
  action: { fontSize: 16, fontWeight: "700", letterSpacing: -0.3 },
  retry: { paddingBottom: 12 },
  card: { paddingBottom: 13 },
  empty: { alignItems: "center", paddingTop: 50, gap: 12 },
  message: { fontSize: 16, lineHeight: 22, textAlign: "center" },
});
