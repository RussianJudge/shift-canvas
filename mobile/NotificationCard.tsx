import Feather from "@expo/vector-icons/Feather";
import { Pressable, StyleSheet, Text, View } from "react-native";
import type { MobileNotification, NotificationDestination } from "../lib/mobile-notifications";
import { formatNotificationAge, NOTIFICATION_TYPES } from "../lib/notifications";
import { BoardCard, ShiftSummary, boardStyles } from "./Board";
import { dateRange, postName, shiftCountText } from "./board-view";
import type { InboxAction } from "./notification-view";
import { cardDates } from "./overtime-view";
import { teamLabel } from "./schedule-view";
import { useColors } from "./theme";

const links = { Schedule: "View schedule", Overtime: "View overtime", Mutuals: "Review mutual" };
const withYear = (dates: string[]) => {
  const years = Array.from(new Set(dates.map(date => date.slice(0, 4))));
  return years.map(year => cardDates(dates.filter(date => date.startsWith(year))) + ", " + year).join(", ");
};

function NotificationBody({ item }: { item: MobileNotification }) {
  const { ink, muted } = useColors();
  const detail = item.detail;
  if (detail?.kind === "overtime") {
    return <ShiftSummary dates={cardDates(detail.dates)} team={teamLabel(detail.team)} code={detail.code}
      shiftKind={detail.shiftKind} badge={shiftCountText(detail.dates.length, detail.shiftKind)} />;
  }
  if (detail?.kind === "mutual") {
    return (
      <View style={s.details}>
        <Text style={[s.strong, { color: ink }]}>{detail.names}</Text>
        <Text style={[s.body, { color: muted }]}>{withYear(detail.dates)} · {withYear(detail.offered)}</Text>
      </View>
    );
  }
  if (detail?.kind === "loan") {
    return (
      <Text style={[s.strong, { color: ink }]}>
        {detail.count > 1 ? detail.count + " shifts from " : ""}{dateRange(detail.date, detail.date)} · {teamLabel(detail.team)}
        {detail.code ? " · " + postName(detail.code) : ""}
      </Text>
    );
  }
  return <Text style={[s.body, { color: muted }]}>{item.body}</Text>;
}

export function NotificationCard({ item, now, disabled, change, navigate }: {
  item: MobileNotification; now: string; disabled: boolean;
  change: (action: InboxAction) => void;
  navigate: (to: NotificationDestination) => void;
}) {
  const colors = useColors();
  const { type, detail, destination } = item;
  const mutual = type === NOTIFICATION_TYPES.mutualApproval;
  const overtime = type === NOTIFICATION_TYPES.overtimePosted || type === NOTIFICATION_TYPES.overtimeRemoved;
  const icon = mutual ? "repeat" : overtime ? "clock" : type === NOTIFICATION_TYPES.scheduleLoan ? "calendar" : "bell";
  const tint = mutual ? colors.board.NIGHT.color : overtime ? colors.accent : colors.muted;
  const title = detail?.kind === "mutual" ? "Mutual approval" : detail?.kind === "overtime" ? "Overtime available"
    : detail?.kind === "loan" ? "Temporary loan" : item.title;
  const age = formatNotificationAge(item.createdAt, now).replace(" ago", "");
  const markRead = () => {
    if (!item.readAt) change({ action: "read", id: item.id });
  };

  return (
    <BoardCard unread={!item.readAt}>
      <Pressable accessibilityRole={item.readAt ? "text" : "button"}
        accessibilityLabel={(item.readAt ? "Read" : "Unread") + ", " + item.title + ", " + item.body + ", " + age}
        accessibilityHint={!item.readAt ? "Marks this notification as read" : undefined}
        disabled={disabled || !!item.readAt} onPress={markRead}
        style={({ pressed }) => [s.main, pressed && boardStyles.pressed]}>
        <View style={boardStyles.row}>
          <Feather name={icon} color={tint} size={23} />
          <Text style={[s.title, { color: colors.ink }]}>{title}</Text>
          <Text style={[s.age, { color: colors.muted }]}>{age}</Text>
        </View>
        <NotificationBody item={item} />
      </Pressable>
      <View style={[s.footer, { borderColor: colors.board.outline }]}>
        {destination && <Pressable accessibilityRole="button" disabled={disabled && !item.readAt}
          accessibilityLabel={links[destination.tab] + ", " + title}
          style={({ pressed }) => [boardStyles.row, s.action, pressed && boardStyles.pressed]}
          onPress={() => { markRead(); navigate(destination); }}>
          <Text style={[s.link, { color: colors.accent }]}>{links[destination.tab]}</Text>
          <Feather name="chevron-right" color={colors.accent} size={18} />
        </Pressable>}
        <Pressable accessibilityLabel={"Clear notification: " + item.title} accessibilityRole="button"
          disabled={disabled} onPress={() => change({ action: "dismiss", id: item.id })}
          style={({ pressed }) => [s.trash, pressed && boardStyles.pressed]}>
          <Feather name="trash-2" color={colors.muted} size={19} />
        </Pressable>
      </View>
    </BoardCard>
  );
}

const s = StyleSheet.create({
  main: { gap: 8, minHeight: 44 },
  title: { flex: 1, fontSize: 18, lineHeight: 23, fontWeight: "800", letterSpacing: -0.4 },
  age: { fontSize: 14, fontWeight: "600" },
  strong: { fontWeight: "700", fontSize: 17, lineHeight: 22, letterSpacing: -0.25 },
  body: { fontSize: 16, lineHeight: 22 },
  details: { gap: 3 },
  footer: { flexDirection: "row", alignItems: "center", borderTopWidth: StyleSheet.hairlineWidth, marginBottom: -8 },
  action: { flexShrink: 1, minHeight: 44, gap: 3 },
  link: { fontSize: 16, fontWeight: "700", flexShrink: 1 },
  trash: { width: 44, height: 44, alignItems: "center", justifyContent: "center", marginLeft: "auto", marginRight: -10 },
});
