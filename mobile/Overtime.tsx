import Feather from "@expo/vector-icons/Feather";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  ActivityIndicator, Alert, AppState, FlatList, Pressable, StyleSheet, Text, View,
} from "react-native";
import type { MobileOvertime, MobileOvertimeCard } from "../lib/mobile-overtime";
import { formatMonthLabel } from "../lib/scheduling";
import { ApiError, changeOvertime, loadOvertime } from "./api";
import { OvertimeFilters } from "./OvertimeFilters";
import { cardDates, filterCards, postName, shiftCount, type Filters } from "./overtime-view";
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
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [availableFilters, setAvailableFilters] = useState<Filters>({});
  const [claimFilters, setClaimFilters] = useState<Filters>({});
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
    const description = [card.team, postName(card.code), shiftLabel(card)].join(" · ") + "\n" + datesLabel(card);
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
  const cards = (mine ? board?.claims : board?.available) ?? [];
  const filters = mine ? claimFilters : availableFilters;
  const setFilters = mine ? setClaimFilters : setAvailableFilters;
  const activeCount = Object.values(filters).filter(Boolean).length;
  const data = activeCount ? filterCards(cards, filters) : cards;
  const palette = colors.overtime;
  const ink = { color: colors.ink };
  const muted = { color: colors.muted };
  const noMatches = !!activeCount && !!cards.length;

  return (
    <View style={[s.page, { backgroundColor: palette.canvas }]}>
      <View style={s.container}>
        <View style={s.header}>
          <View style={s.row}>
            <Text accessibilityRole="header" style={[s.title, ink]}>Overtime</Text>
            <Pressable accessibilityRole="button" accessibilityLabel={"Filter overtime, " + activeCount + " active"}
              disabled={!board || !!savingId} onPress={() => setFiltersOpen(true)}
              style={({ pressed }) => [s.filter, { backgroundColor: palette.track }, pressed && s.pressed]}>
              <Feather name="sliders" size={22} color={activeCount ? colors.accent : colors.ink}
                style={{ transform: [{ rotate: "90deg" }] }} />
              {activeCount > 0 && <Text maxFontSizeMultiplier={1} style={[s.filterCount, { backgroundColor: palette.claim }]}>{activeCount}</Text>}
            </Pressable>
          </View>
          <View style={[s.tabs, { backgroundColor: palette.track }]}>
            {["Available", "My claims"].map((label, i) => {
              const selected = mine === (i === 1);
              return (
                <Pressable key={label} accessibilityRole="tab" accessibilityState={{ selected }}
                  disabled={!!savingId}
                  style={[s.tab, selected && s.raised, selected && { backgroundColor: palette.segment, shadowColor: palette.shadow }]}
                  onPress={() => { setMine(i === 1); setNotice(""); }}>
                  <Text style={[s.tabText, selected ? ink : muted]}>{label}</Text>
                </Pressable>
              );
            })}
          </View>
          {board && (
            <View style={s.monthRow}>
              <Text style={[s.month, ink]}>{formatMonthLabel(board.month)}</Text>
              {[-1, 1].map(delta => {
                const month = board.months[monthIndex + delta];
                return (
                  <Pressable key={delta} accessibilityLabel={delta < 0 ? "Previous month" : "Next month"}
                    accessibilityRole="button" style={s.arrow} disabled={!month || pending}
                    onPress={() => { setNotice(""); void refresh(month); }}>
                    {({ pressed }) => (
                      <View style={[s.circle, { backgroundColor: palette.circle, borderColor: palette.outline },
                        (!month || pressed) && s.pressed]}>
                        <Feather name={delta < 0 ? "chevron-left" : "chevron-right"} size={21} color={colors.ink} />
                      </View>
                    )}
                  </Pressable>
                );
              })}
            </View>
          )}
          {board && !board.linked && <Text style={[s.message, muted]}>
            Ask your leader to link your account to an employee on a team to claim overtime.
          </Text>}
          {!!notice && <Text accessibilityRole="alert" style={[s.message, ink]}>{notice}</Text>}
          {!!error && <Pressable accessibilityRole="button" onPress={() => void refresh()}>
            <Text accessibilityRole="alert" style={[s.message, { color: colors.accent }]}>{error} Retry</Text>
          </Pressable>}
        </View>
        {!board && loading && <ActivityIndicator style={s.message} color={colors.accent} />}
        {board && (
          <FlatList key={board.month + mine + JSON.stringify(filters)} data={data} keyExtractor={card => card.id}
            contentContainerStyle={s.list} refreshing={loading} onRefresh={() => void refresh()}
            ListEmptyComponent={!error && !loading ? (
              <View style={s.empty}>
                <Feather name={noMatches ? "filter" : "calendar"} color={colors.muted} size={28} />
                <Text style={[s.message, muted]}>
                  {noMatches ? "No shifts match your filters." :
                    mine ? "No upcoming claims this month." : "No unclaimed overtime this month."}
                </Text>
                {noMatches && <Pressable accessibilityRole="button" style={s.action} onPress={() => setFilters({})}>
                  <Text style={[s.buttonText, { color: colors.accent }]}>Clear filters</Text>
                </Pressable>}
              </View>
            ) : undefined}
            renderItem={({ item }) => (
              <ShiftCard card={item} mine={mine} saving={savingId === item.id}
                disabled={pending || !!error} onPress={() => confirm(item)} />
            )}
          />
        )}
      </View>
      {filtersOpen && <OvertimeFilters cards={cards} filters={filters} onClose={() => setFiltersOpen(false)}
        onApply={next => { setFilters(next); setFiltersOpen(false); }} />}
    </View>
  );
}

function ShiftCard({ card, mine, saving, disabled, onPress }: {
  card: MobileOvertimeCard; mine: boolean; saving: boolean; disabled: boolean; onPress: () => void;
}) {
  const colors = useColors();
  const palette = colors.overtime;
  const muted = { color: colors.muted };
  const ink = { color: colors.ink };
  const badge = card.shiftKind ? palette[card.shiftKind] : { backgroundColor: palette.post, color: palette.postText };
  const post = postName(card.code);
  const showLabel = card.label && ![card.code, post].some(text => text.toLowerCase() === card.label.toLowerCase());
  const action = mine ? "Release" : "Claim";

  return (
    <View style={[s.card, s.raised, { backgroundColor: palette.surface, borderColor: palette.edge, shadowColor: palette.shadow }]}>
      <View style={s.cardHeader}>
        <Text accessibilityRole="header" accessibilityLabel={datesLabel(card)} style={[s.dates, ink]}>
          {cardDates(card.dates)}
        </Text>
        <View style={[s.badge, { backgroundColor: badge.backgroundColor }]}>
          <Feather name={card.shiftKind === "DAY" ? "sun" : card.shiftKind === "NIGHT" ? "moon" : "clock"}
            size={17} color={badge.color} />
          <Text style={[s.badgeText, { color: badge.color }]}>{shiftCount(card)}</Text>
        </View>
      </View>
      <View style={s.meta}>
        <View style={s.row}>
          <Feather name="users" size={18} color={colors.muted} />
          <Text style={[s.team, ink]}>{card.team}</Text>
        </View>
        <View style={[s.dot, { backgroundColor: colors.muted }]} />
        <View style={[s.post, { backgroundColor: palette.post }]}>
          <Text style={[s.postText, { color: palette.postText }]}>{post}</Text>
        </View>
        {!!showLabel && <Text style={[s.caption, muted]}>{card.label}</Text>}
      </View>
      {!!card.coverageCode && <Text style={[s.caption, muted]}>
        You work {post}. A teammate moves to {postName(card.coverageCode)}.
      </Text>}
      {card.needsConfirmation && <View style={s.row}>
        <Feather name="alert-circle" size={17} color={colors.accent} />
        <Text style={[s.caption, { color: colors.accent }]}>Follows a night shift. Confirmation required.</Text>
      </View>}
      <View style={[s.divider, { backgroundColor: palette.outline }]} />
      {card.blockedReason ? (
        <View style={s.locked}>
          <Feather name="lock" size={18} color={colors.muted} />
          <Text style={[s.caption, muted]}>{card.blockedReason}</Text>
        </View>
      ) : (
        <View style={s.actions}>
          {mine ? (
            <View style={s.row}>
              <Feather name="check-circle" size={19} color={palette.claimed} />
              <Text style={[s.status, { color: palette.claimed }]}>Claimed</Text>
            </View>
          ) : (
            <Text style={[s.status, muted]}>{card.openSlots}{card.openSlots === 1 ? " opening" : " openings"}</Text>
          )}
          <Pressable accessibilityRole="button" accessibilityLabel={[action, card.team, post, datesLabel(card)].join(", ")}
            disabled={disabled} accessibilityState={{ disabled, busy: saving }}
            style={({ pressed }) => [s.action, mine ? { borderColor: colors.accent } : { backgroundColor: palette.claim },
              (pressed || (disabled && !saving)) && s.pressed]} onPress={onPress}>
            <Text style={[s.buttonText, { color: mine ? colors.accent : "#fff" }]}>
              {saving ? mine ? "Releasing..." : "Claiming..." : action}
            </Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  page: { flex: 1 },
  container: { flex: 1, width: "100%", maxWidth: 640, alignSelf: "center" },
  header: { paddingHorizontal: 20, paddingTop: 14 },
  row: { flexDirection: "row", alignItems: "center", gap: 8, maxWidth: "100%" },
  title: { flex: 1, fontSize: 34, fontWeight: "800", letterSpacing: -1.2 },
  filter: { width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center" },
  filterCount: { position: "absolute", right: -3, top: -3, minWidth: 18, height: 18, borderRadius: 9,
    overflow: "hidden", fontSize: 12, fontWeight: "700", textAlign: "center", lineHeight: 18, color: "#fff" },
  tabs: { flexDirection: "row", borderRadius: 14, padding: 3, marginTop: 15, marginBottom: 13 },
  tab: { flex: 1, minHeight: 41, paddingVertical: 6, justifyContent: "center", alignItems: "center", borderRadius: 11 },
  tabText: { fontSize: 16, fontWeight: "700", letterSpacing: -0.3 },
  raised: { shadowOffset: { width: 0, height: 3 }, shadowOpacity: 0.1, shadowRadius: 5, elevation: 3 },
  monthRow: { flexDirection: "row", alignItems: "center", marginRight: -5, marginBottom: 5 },
  month: { flex: 1, fontSize: 21, fontWeight: "800", letterSpacing: -0.55 },
  arrow: { height: 44, width: 44, justifyContent: "center", alignItems: "center" },
  circle: { width: 35, height: 35, borderRadius: 18, borderWidth: 1, alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.5 },
  message: { fontSize: 15, lineHeight: 21, paddingVertical: 12 },
  empty: { alignItems: "center", paddingTop: 50 },
  list: { paddingHorizontal: 16, paddingTop: 7, paddingBottom: 18, gap: 13 },
  card: { borderWidth: 1, borderRadius: 18, paddingHorizontal: 16, paddingTop: 14, paddingBottom: 12, gap: 10 },
  cardHeader: { flexDirection: "row", alignItems: "flex-start", flexWrap: "wrap", gap: 7, justifyContent: "space-between" },
  dates: { fontSize: 24, fontWeight: "800", letterSpacing: -0.65, flexShrink: 1 },
  badge: { flexDirection: "row", alignItems: "center", paddingHorizontal: 10, paddingVertical: 5, gap: 6, borderRadius: 11 },
  badgeText: { fontSize: 15, fontWeight: "700" },
  meta: { flexDirection: "row", flexWrap: "wrap", gap: 10, alignItems: "center" },
  team: { fontSize: 16, fontWeight: "700", flexShrink: 1 },
  dot: { width: 4, height: 4, borderRadius: 2 },
  post: { paddingHorizontal: 9, paddingVertical: 4, borderRadius: 8, maxWidth: "100%" },
  postText: { fontSize: 14, fontWeight: "600", flexShrink: 1 },
  caption: { fontSize: 14, lineHeight: 20, flexShrink: 1 },
  divider: { height: StyleSheet.hairlineWidth, marginTop: 2 },
  locked: { flexDirection: "row", gap: 9, alignItems: "center", paddingVertical: 4 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center", justifyContent: "space-between" },
  status: { fontSize: 16, fontWeight: "600" },
  action: { minHeight: 44, minWidth: 126, maxWidth: "100%", paddingHorizontal: 14, paddingVertical: 6,
    alignItems: "center", justifyContent: "center", borderRadius: 11, borderWidth: 1.5, borderColor: "transparent" },
  buttonText: { fontSize: 17, fontWeight: "700", letterSpacing: -0.3 },
});
