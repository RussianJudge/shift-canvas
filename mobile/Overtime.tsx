import Feather from "@expo/vector-icons/Feather";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  ActivityIndicator, Alert, AppState, FlatList, Pressable, StyleSheet, Text, View,
} from "react-native";
import type { MobileOvertime, MobileOvertimeCard } from "../lib/mobile-overtime";
import { formatMonthLabel } from "../lib/scheduling";
import { ApiError, changeOvertime, loadOvertime } from "./api";
import { useColors } from "./theme";

const dateFormat = new Intl.DateTimeFormat("en-US", {
  weekday: "short", month: "short", day: "numeric", timeZone: "UTC",
});

function datesLabel(card: MobileOvertimeCard) {
  return card.dates.map(date => dateFormat.format(new Date(date + "T00:00:00Z"))).join(" · ");
}

function shiftLabel(card: MobileOvertimeCard) {
  const count = card.dates.length;
  const kind = card.shiftKind === "DAY" ? "day " : card.shiftKind === "NIGHT" ? "night " : "";
  return count + " " + kind + (count === 1 ? "shift" : "shifts");
}

type Props = {
  token: string;
  onExpired: () => void;
  onChanged: () => void;
  onSaving: (saving: boolean) => void;
};

export function Overtime({ token, onExpired, onChanged, onSaving }: Props) {
  const colors = useColors();
  const [board, setBoard] = useState<MobileOvertime>();
  const [mine, setMine] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [savingId, setSavingId] = useState("");
  const saving = useRef(false);
  const read = useRef<AbortController | null>(null);
  const pending = loading || !!savingId;

  async function refresh(month = board?.month) {
    if (saving.current) return;
    read.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    setLoading(true);
    setError("");
    try {
      const data = await loadOvertime(token, month, controller);
      if (read.current === controller) setBoard(data);
    } catch (cause) {
      if (read.current !== controller) return;
      if (cause instanceof ApiError && cause.status === 401) return onExpired();
      setError(cause instanceof ApiError ? cause.message : "Unable to load overtime.");
    } finally {
      if (read.current === controller) setLoading(false);
    }
  }

  const reload = useEffectEvent(() => void refresh());
  useEffect(() => {
    reload();
    const listener = AppState.addEventListener("change", state => {
      if (state === "active") reload();
    });
    return () => {
      listener.remove();
      read.current?.abort();
      read.current = null;
    };
  }, [token]);

  async function submit(card: MobileOvertimeCard) {
    if (!board || saving.current) return;
    saving.current = true;
    onSaving(true);
    setSavingId(card.id);
    setNotice("");
    try {
      await changeOvertime(token, {
        id: card.id, month: board.month, action: mine ? "release" : "claim",
        confirmedNightShiftTurnaround: card.needsConfirmation,
      });
      setNotice(mine ? "Overtime released." : "Overtime claimed. View it in My claims.");
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) {
        onExpired();
        return;
      }
      setNotice(cause instanceof ApiError && cause.status === 409
        ? cause.message : "Couldn't confirm the change. Check My claims before trying again.");
    } finally {
      saving.current = false;
      setSavingId("");
      onSaving(false);
    }
    // A timeout can follow a successful write. Reconcile both views, never replay a write.
    onChanged();
    void refresh();
  }

  function confirm(card: MobileOvertimeCard) {
    if (pending || error || card.blockedReason) return;
    const warning = card.needsConfirmation;
    const description = [card.team, card.code, shiftLabel(card)].join(" · ") + "\n" + datesLabel(card);
    Alert.alert(
      warning ? "Day shift after a night shift" : mine ? "Release overtime?" : "Claim overtime?",
      description + (warning
        ? "\n\nThe first day shift follows your assigned night shift. Confirm you are on a modified schedule and can work this shift."
        : ""),
      [
        { text: "Cancel", style: "cancel" },
        { text: mine ? "Release" : warning ? "Confirm and claim" : "Claim",
          style: mine ? "destructive" : "default", onPress: () => void submit(card) },
      ],
    );
  }

  const monthIndex = board ? board.months.indexOf(board.month) : -1;
  const data = mine ? board?.claims : board?.available;
  return (
    <View style={s.page}>
      <Text accessibilityRole="header" style={[s.title, { color: colors.ink }]}>Overtime</Text>
      <View style={[s.tabs, { backgroundColor: colors.inset }]}>
        {["Available", "My claims"].map((label, i) => {
          const selected = mine === (i === 1);
          return (
            <Pressable key={label} accessibilityRole="tab" accessibilityState={{ selected }}
              disabled={!!savingId} style={[s.tab, selected && { backgroundColor: colors.paper }]}
              onPress={() => { setMine(i === 1); setNotice(""); }}>
              <Text style={[s.buttonText, { color: selected ? colors.ink : colors.muted }]}>{label}</Text>
            </Pressable>
          );
        })}
      </View>
      {board && (
        <View style={s.row}>
          <Text style={[s.month, { color: colors.ink }]}>{formatMonthLabel(board.month)}</Text>
          {[-1, 1].map(delta => {
            const month = board.months[monthIndex + delta];
            return (
              <Pressable key={delta} accessibilityLabel={delta < 0 ? "Previous month" : "Next month"}
                accessibilityRole="button" style={s.arrow} disabled={!month || pending}
                onPress={() => { setNotice(""); void refresh(month); }}>
                <View style={[s.circle, { backgroundColor: colors.inset, opacity: month ? 1 : 0.35 }]}>
                  <Feather name={delta < 0 ? "chevron-left" : "chevron-right"} size={20} color={colors.ink} />
                </View>
              </Pressable>
            );
          })}
        </View>
      )}
      {board && !board.linked && <Text style={[s.message, { color: colors.muted }]}>
        Ask your leader to link your account to an employee on a team to claim overtime.
      </Text>}
      {notice && <Text accessibilityRole="alert" style={[s.message, { color: colors.ink }]}>{notice}</Text>}
      {error && <Pressable accessibilityRole="button" onPress={() => void refresh()}>
        <Text accessibilityRole="alert" style={[s.message, { color: colors.accent }]}>{error} Retry</Text>
      </Pressable>}
      {!board && loading && <ActivityIndicator style={s.message} color={colors.accent} />}
      {board && (
        <FlatList key={board.month + mine} data={data} keyExtractor={card => card.id}
          refreshing={loading} onRefresh={() => void refresh()}
          ListEmptyComponent={!error && !loading ? (
            <Text style={[s.message, { color: colors.muted }]}>
              {mine ? "No upcoming claims this month." : "No unclaimed overtime this month."}
            </Text>
          ) : undefined}
          ListFooterComponent={<Text style={[s.footer, { color: colors.muted }]}>Pull down to refresh · Edmonton time</Text>}
          renderItem={({ item }) => (
            <ShiftCard card={item} mine={mine} saving={savingId === item.id}
              disabled={pending || !!error} onPress={() => confirm(item)} />
          )}
        />
      )}
    </View>
  );
}

function ShiftCard({ card, mine, saving, disabled, onPress }: {
  card: MobileOvertimeCard; mine: boolean; saving: boolean; disabled: boolean; onPress: () => void;
}) {
  const colors = useColors();
  const muted = { color: colors.muted };
  const ink = { color: colors.ink };
  return (
    <View style={[s.card, { borderColor: colors.line }]}>
      <View style={s.row}>
        {card.shiftKind && <Feather name={card.shiftKind === "DAY" ? "sun" : "moon"}
          size={18} color={colors[card.shiftKind]} />}
        <Text style={[s.team, ink]}>{card.team}</Text>
        <Text style={[s.caption, muted]}>{shiftLabel(card)}</Text>
      </View>
      <Text style={[s.dates, ink]}>{datesLabel(card)}</Text>
      <Text style={[s.post, ink]}>{card.code}{card.label !== card.code ? " · " + card.label : ""}</Text>
      {card.coverageCode && <Text style={[s.caption, muted]}>
        You work {card.code}. A teammate moves to {card.coverageCode}.
      </Text>}
      {card.needsConfirmation && <Text style={[s.caption, { color: colors.accent }]}>
        Follows a night shift. Confirmation required.
      </Text>}
      {card.blockedReason ? <Text style={[s.caption, muted]}>{card.blockedReason}</Text> : (
        <View style={s.row}>
          <Text style={[s.slots, muted]}>
            {mine ? "Claimed" : card.openSlots + (card.openSlots === 1 ? " opening" : " openings")}
          </Text>
          <Pressable accessibilityRole="button" disabled={disabled} accessibilityState={{ disabled, busy: saving }}
            style={({ pressed }) => [s.action, { backgroundColor: mine ? colors.inset : colors.selected,
              opacity: pressed || (disabled && !saving) ? 0.55 : 1 }]} onPress={onPress}>
            <Text style={[s.buttonText, { color: mine ? colors.accent : "#fff" }]}>
              {mine ? saving ? "Releasing..." : "Release" : saving ? "Claiming..." : "Claim"}
            </Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  page: { flex: 1, width: "100%", maxWidth: 640, alignSelf: "center", paddingHorizontal: 18, paddingTop: 16 },
  title: { fontSize: 30, fontWeight: "800", letterSpacing: -1 },
  tabs: { flexDirection: "row", borderRadius: 10, padding: 4, marginTop: 16, marginBottom: 10 },
  tab: { flex: 1, minHeight: 40, justifyContent: "center", alignItems: "center", borderRadius: 7 },
  row: { flexDirection: "row", alignItems: "center", gap: 8 },
  month: { flex: 1, fontSize: 19, fontWeight: "700", letterSpacing: -0.5 },
  arrow: { height: 44, width: 44, justifyContent: "center", alignItems: "center" },
  circle: { width: 34, height: 34, borderRadius: 17, alignItems: "center", justifyContent: "center" },
  message: { fontSize: 15, lineHeight: 21, paddingVertical: 12 },
  card: { paddingVertical: 16, borderTopWidth: 1, gap: 8 },
  team: { flex: 1, fontSize: 16, fontWeight: "600" },
  caption: { fontSize: 14, lineHeight: 20, flexShrink: 1 },
  dates: { fontSize: 18, fontWeight: "700", lineHeight: 25 },
  post: { fontSize: 16, lineHeight: 21 },
  slots: { flex: 1, fontSize: 14 },
  action: { minWidth: 110, paddingHorizontal: 16, minHeight: 44, alignItems: "center", justifyContent: "center", borderRadius: 9 },
  buttonText: { fontSize: 14, fontWeight: "600" },
  footer: { fontSize: 12, marginVertical: 14 },
});
