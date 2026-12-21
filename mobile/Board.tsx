import Feather from "@expo/vector-icons/Feather";
import type { ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { formatMonthLabel } from "../lib/scheduling";
import type { ShiftKind } from "../lib/types";
import { postName } from "./board-view";
import { useColors } from "./theme";

export function BoardTabs({ labels, second, onChange, disabled }: {
  labels: [string, string]; second: boolean; onChange: (second: boolean) => void; disabled?: boolean;
}) {
  const { board, ink, muted } = useColors();
  return (
    <View style={[s.tabs, { backgroundColor: board.track }]}>
      {labels.map((label, i) => {
        const selected = second === (i === 1);
        return (
          <Pressable key={label} accessibilityRole="tab" accessibilityState={{ selected, disabled }}
            disabled={disabled} onPress={() => onChange(i === 1)}
            style={[s.tab, selected && s.raised, selected && { backgroundColor: board.segment, shadowColor: board.shadow }]}>
            <Text style={[s.tabText, { color: selected ? ink : muted }]}>{label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function BoardPeriod({ month, year, onToday, previous, next, disabled }: {
  onToday?: () => void; previous?: () => void; next?: () => void; disabled?: boolean;
} & ({ month: string; year?: never } | { year: string; month?: never })) {
  const { board, ink, accent } = useColors();
  const unit = year ? "year" : onToday ? "week" : "month";
  return (
    <View style={s.monthRow}>
      <Text style={[s.month, { color: ink }]}>{month !== undefined ? formatMonthLabel(month) : year}</Text>
      {onToday && (
        <Pressable accessibilityRole="button" onPress={onToday} style={({ pressed }) => [s.today, pressed && s.pressed]}>
          <Text style={[s.tabText, { color: accent }]}>Today</Text>
        </Pressable>
      )}
      {[previous, next].map((onPress, i) => (
        <Pressable key={i} accessibilityLabel={(i === 0 ? "Previous " : "Next ") + unit}
          accessibilityRole="button" style={s.arrow} disabled={!onPress || disabled} onPress={onPress}>
          {({ pressed }) => (
            <View style={[s.circle, { backgroundColor: board.circle, borderColor: board.outline },
              (!onPress || pressed) && s.pressed]}>
              <Feather name={i === 0 ? "chevron-left" : "chevron-right"} size={21} color={ink} />
            </View>
          )}
        </Pressable>
      ))}
    </View>
  );
}

export function BoardCard({ children, unread }: { children: ReactNode; unread?: boolean }) {
  const { board, keyline } = useColors();
  return (
    <View style={[s.card, s.raised, { backgroundColor: board.surface, borderColor: board.edge, shadowColor: board.shadow },
      unread && { borderColor: keyline, borderWidth: 1.5 }]}>
      {children}
    </View>
  );
}

export function PostChip({ code }: { code: string }) {
  const { board } = useColors();
  return (
    <View style={[s.post, { backgroundColor: board.post }]}>
      <Text style={[s.postText, { color: board.postText }]}>{postName(code)}</Text>
    </View>
  );
}

export function ShiftHeading({ dates, dateLabel, shiftKind, badge }: {
  dates: string; dateLabel?: string; shiftKind?: ShiftKind | null; badge?: string;
}) {
  const { board, ink } = useColors();
  const working = shiftKind === "DAY" || shiftKind === "NIGHT";
  const tint = working ? board[shiftKind] : { backgroundColor: board.post, color: board.postText };
  const icon = shiftKind === "DAY" ? "sun" : shiftKind === "NIGHT" ? "moon" : shiftKind === "OFF" ? "coffee" : "clock";
  return (
    <View style={s.cardHeader}>
      <Text accessibilityRole="header" accessibilityLabel={dateLabel} style={[s.dates, { color: ink }]}>{dates}</Text>
      {!!badge && (
        <View style={[s.badge, { backgroundColor: tint.backgroundColor }]}>
          <Feather name={icon} size={17} color={tint.color} />
          <Text style={[s.badgeText, { color: tint.color }]}>{badge}</Text>
        </View>
      )}
    </View>
  );
}

export function ShiftSummary({ team, code, detail, rosterSize, ...heading }: Parameters<typeof ShiftHeading>[0] & {
  team: string; code?: string; detail?: string | null; rosterSize?: number;
}) {
  const { ink, muted } = useColors();
  const showDetail = detail && ![team, code, code && postName(code), heading.badge].some(text => text?.toLowerCase() === detail.toLowerCase());
  return (
    <>
      <ShiftHeading {...heading} />
      <View style={s.meta}>
        <View style={s.row}>
          <Feather name="users" size={18} color={muted} />
          <Text style={[s.team, { color: ink }]}>{team}</Text>
        </View>
        {(!!code || rosterSize !== undefined) && <View style={[s.dot, { backgroundColor: muted }]} />}
        {!!code && <PostChip code={code} />}
        {rosterSize !== undefined && <Text style={[s.rosterCount, { color: ink }]}>{rosterSize} on roster</Text>}
        {!!showDetail && <Text style={[s.caption, { color: muted }]}>{detail}</Text>}
      </View>
    </>
  );
}

const s = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 8, maxWidth: "100%" },
  title: { flex: 1, fontSize: 34, fontWeight: "800", letterSpacing: -1.2 },
  headerAction: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" },
  tabs: { flexDirection: "row", borderRadius: 14, padding: 3, marginTop: 15, marginBottom: 13 },
  tab: { flex: 1, minHeight: 41, paddingVertical: 6, justifyContent: "center", alignItems: "center", borderRadius: 11 },
  tabText: { fontSize: 16, fontWeight: "700", letterSpacing: -0.3 },
  raised: { shadowOffset: { width: 0, height: 3 }, shadowOpacity: 0.1, shadowRadius: 5, elevation: 3 },
  monthRow: { flexDirection: "row", alignItems: "center", marginRight: -5, marginBottom: 5 },
  month: { flex: 1, fontSize: 21, fontWeight: "800", letterSpacing: -0.55 },
  arrow: { height: 44, width: 44, justifyContent: "center", alignItems: "center" },
  circle: { width: 35, height: 35, borderRadius: 18, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.5 },
  card: { borderWidth: 1, borderRadius: 18, paddingHorizontal: 16, paddingTop: 14, paddingBottom: 12, gap: 10 },
  cardHeader: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 7, justifyContent: "space-between" },
  dates: { fontSize: 24, fontWeight: "800", letterSpacing: -0.65, flexShrink: 1 },
  badge: { maxWidth: "100%", flexDirection: "row", alignItems: "center", paddingHorizontal: 10, paddingVertical: 5, gap: 6, borderRadius: 11 },
  badgeText: { flexShrink: 1, fontSize: 15, fontWeight: "700" },
  meta: { flexDirection: "row", flexWrap: "wrap", gap: 10, alignItems: "center" },
  team: { fontSize: 16, fontWeight: "700", flexShrink: 1 },
  dot: { width: 4, height: 4, borderRadius: 2 },
  post: { paddingHorizontal: 9, paddingVertical: 4, borderRadius: 8, maxWidth: "100%" },
  postText: { fontSize: 14, fontWeight: "600", flexShrink: 1 },
  caption: { fontSize: 14, lineHeight: 20, flexShrink: 1 },
  today: { minHeight: 44, paddingHorizontal: 8, justifyContent: "center" },
  rosterCount: { fontSize: 16, fontWeight: "500" },
});

export const boardStyles = { title: s.title, headerAction: s.headerAction, row: s.row, pressed: s.pressed };
