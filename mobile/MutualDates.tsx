import Feather from "@expo/vector-icons/Feather";
import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { MobileMutuals, MutualPost } from "../lib/mobile-mutuals";
import { formatMutualDate, getMutualShiftDates } from "../lib/mutuals";
import { shiftMonthKey } from "../lib/scheduling";
import { BoardPeriod, boardStyles } from "./Board";
import { BoardSheet } from "./BoardSheet";
import { initialOfferMonth, shiftDescription } from "./mutual-view";
import { teamLabel } from "./schedule-view";
import { useColors } from "./theme";

type Props = {
  board: MobileMutuals;
  post?: MutualPost;
  disabled: boolean;
  onClose: () => void;
  onSubmit: (dates: string[]) => void;
};

const weekday = new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" });

export function MutualDates({ board, post, disabled, onClose, onSubmit }: Props) {
  const colors = useColors();
  const [month, setMonth] = useState(() => initialOfferMonth(board, post?.dates[0]));
  const [selected, setSelected] = useState<string[]>([]);
  const maximum = post?.dates.length ?? board.maximum;
  const full = maximum !== null && selected.length >= maximum;
  const ready = !disabled && selected.length > 0 && (!post || selected.length === post.dates.length);
  const ink = { color: colors.ink };
  const muted = { color: colors.muted };
  if (!board.rotation) return null;
  const days = getMutualShiftDates(board.rotation, month, board.limit);

  function toggle(date: string) {
    setSelected(current => current.includes(date)
      ? current.filter(day => day !== date)
      : maximum !== null && current.length >= maximum ? current : [...current, date].sort());
  }

  return (
    <BoardSheet title={post ? "Apply to mutual" : "Create mutual"} onClose={onClose}>
      <ScrollView contentContainerStyle={s.content}>
        {post && <View style={[s.summary, { backgroundColor: colors.inset }]}>
          <Text style={[s.label, ink]}>You cover {post.name}</Text>
          <Text style={[s.note, muted]}>{shiftDescription(post)}</Text>
        </View>}
        <Text style={[s.label, ink]}>{post ? "Offer in return" : "Choose shifts"} · {teamLabel(board.rotation.name)}</Text>
        <Text style={[s.note, muted]}>Regular shifts through {formatMutualDate(board.limit)}</Text>
        <BoardPeriod month={month}
          previous={month > board.today.slice(0, 4) + "-01" ? () => setMonth(shiftMonthKey(month, -1)) : undefined}
          next={month < board.limit.slice(0, 7) ? () => setMonth(shiftMonthKey(month, 1)) : undefined} />
        <View style={s.grid}>
          {!days.length && <Text style={muted}>No regular shifts available this month.</Text>}
          {days.map(({ date, shiftKind }) => {
            const checked = selected.includes(date);
            const locked = !checked && full;
            const day = shiftKind === "DAY";
            const tint = colors.board[shiftKind];
            return (
              <Pressable key={date} accessibilityRole="checkbox" accessibilityState={{ checked, disabled: locked }}
                accessibilityLabel={formatMutualDate(date) + (day ? ", day shift" : ", night shift")}
                disabled={locked} onPress={() => toggle(date)}
                style={({ pressed }) => [s.day, { borderColor: checked ? colors.accent : colors.board.edge,
                  backgroundColor: checked ? colors.board.track : colors.board.canvas }, (locked || pressed) && boardStyles.pressed]}>
                <View style={boardStyles.row}>
                  <Text style={[s.label, ink]}>{weekday.format(new Date(date + "T00:00:00Z"))} {Number(date.slice(-2))}</Text>
                  {checked && <Feather name="check-circle" color={colors.accent} size={16} />}
                </View>
                <View style={[s.shift, { backgroundColor: tint.backgroundColor }]}>
                  <Feather name={day ? "sun" : "moon"} color={tint.color} size={14} />
                  <Text style={[s.small, { color: tint.color }]}>{day ? "Day" : "Night"}</Text>
                </View>
              </Pressable>
            );
          })}
        </View>
        {selected.length > 0 && <View style={s.grid}>
          {selected.map(date => (
            <Pressable key={date} accessibilityRole="button" accessibilityLabel={"Remove " + formatMutualDate(date)}
              onPress={() => toggle(date)} style={[s.remove, { backgroundColor: colors.inset }]}>
              <Text style={[s.small, ink]}>{formatMutualDate(date)}</Text>
              <Feather name="x" size={16} color={colors.muted} />
            </Pressable>
          ))}
        </View>}
      </ScrollView>
      <View style={[s.footer, { borderColor: colors.line }]}>
        <Text style={[s.note, muted]}>{selected.length}{maximum !== null ? " / " + maximum : ""} selected</Text>
        <Pressable accessibilityRole="button" disabled={!ready} accessibilityState={{ disabled: !ready }}
          onPress={() => onSubmit(selected)}
          style={({ pressed }) => [s.submit, { backgroundColor: colors.board.claim }, (!ready || pressed) && boardStyles.pressed]}>
          <Text style={[s.label, s.white]}>{post ? "Apply" : "Post shifts"}</Text>
        </Pressable>
      </View>
    </BoardSheet>
  );
}

const s = StyleSheet.create({
  content: { gap: 9, paddingBottom: 18 },
  summary: { borderRadius: 13, gap: 5, padding: 14, marginBottom: 8 },
  label: { fontSize: 16, fontWeight: "700", flexShrink: 1 },
  note: { fontSize: 15, lineHeight: 21, flexShrink: 1 },
  small: { fontSize: 14, fontWeight: "600" },
  grid: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  day: { width: "48%", gap: 7, borderWidth: 1.5, padding: 10, borderRadius: 12 },
  shift: { alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 8,
    paddingVertical: 4, borderRadius: 8 },
  remove: { minHeight: 44, flexDirection: "row", alignItems: "center", gap: 7, paddingHorizontal: 10, borderRadius: 12 },
  footer: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 14, flexDirection: "row", alignItems: "center", gap: 12 },
  submit: { flex: 1, minHeight: 48, justifyContent: "center", alignItems: "center", borderRadius: 12 },
  white: { color: "#fff" },
});
