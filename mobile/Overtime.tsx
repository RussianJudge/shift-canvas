import Feather from "@expo/vector-icons/Feather";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import {
  ActivityIndicator, Alert, AppState, FlatList, Pressable, StyleSheet, Text, View,
} from "react-native";
import type { MobileOvertime, MobileOvertimeCard } from "../lib/mobile-overtime";
import { ApiError, changeOvertime, loadOvertime } from "./api";
import { BoardCard, BoardPeriod, BoardTabs, ShiftSummary, boardStyles } from "./Board";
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
  initialMonth?: string;
  onExpired: () => void;
  onChanged: () => void;
  onSaving: (saving: boolean) => void;
};

export function Overtime({ token, initialMonth, onExpired, onChanged, onSaving }: Props) {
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

  async function refresh(month = board?.month ?? initialMonth) {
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

  function changeMonth(month: string) {
    setNotice("");
    void refresh(month);
  }

  const monthIndex = board ? board.months.indexOf(board.month) : -1;
  const cards = (mine ? board?.claims : board?.available) ?? [];
  const filters = mine ? claimFilters : availableFilters;
  const setFilters = mine ? setClaimFilters : setAvailableFilters;
  const activeCount = Object.values(filters).filter(Boolean).length;
  const data = activeCount ? filterCards(cards, filters) : cards;
  const palette = colors.board;
  const ink = { color: colors.ink };
  const muted = { color: colors.muted };
  const noMatches = !!activeCount && !!cards.length;

  return (
    <View style={[s.page, { backgroundColor: palette.canvas }]}>
      <View style={s.container}>
        <View style={s.header}>
          <View style={boardStyles.row}>
            <Text accessibilityRole="header" style={[boardStyles.title, ink]}>Overtime</Text>
            <Pressable accessibilityRole="button" accessibilityLabel={"Filter overtime, " + activeCount + " active"}
              disabled={!board || !!savingId} onPress={() => setFiltersOpen(true)}
              style={({ pressed }) => [boardStyles.headerAction, { backgroundColor: palette.track }, pressed && boardStyles.pressed]}>
              <Feather name="sliders" size={22} color={activeCount ? colors.accent : colors.ink}
                style={{ transform: [{ rotate: "90deg" }] }} />
              {activeCount > 0 && <Text maxFontSizeMultiplier={1} style={[s.filterCount, { backgroundColor: palette.claim }]}>{activeCount}</Text>}
            </Pressable>
          </View>
          <BoardTabs labels={["Available", "My claims"]} second={mine} disabled={!!savingId}
            onChange={value => { setMine(value); setNotice(""); }} />
          {board && <BoardPeriod month={board.month} disabled={pending}
            previous={board.months[monthIndex - 1] ? () => changeMonth(board.months[monthIndex - 1]) : undefined}
            next={board.months[monthIndex + 1] ? () => changeMonth(board.months[monthIndex + 1]) : undefined} />}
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
  const palette = colors.board;
  const muted = { color: colors.muted };
  const post = postName(card.code);
  const action = mine ? "Release" : "Claim";

  return (
    <BoardCard>
      <ShiftSummary dates={cardDates(card.dates)} dateLabel={datesLabel(card)} shiftKind={card.shiftKind}
        badge={shiftCount(card)} team={card.team} code={card.code} detail={card.label} />
      {!!card.coverageCode && <Text style={[s.caption, muted]}>
        You work {post}. A teammate moves to {postName(card.coverageCode)}.
      </Text>}
      {card.needsConfirmation && <View style={boardStyles.row}>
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
            <View style={boardStyles.row}>
              <Feather name="check-circle" size={19} color={palette.claimed} />
              <Text style={[s.status, { color: palette.claimed }]}>Claimed</Text>
            </View>
          ) : (
            <Text style={[s.status, muted]}>{card.openSlots}{card.openSlots === 1 ? " opening" : " openings"}</Text>
          )}
          <Pressable accessibilityRole="button" accessibilityLabel={[action, card.team, post, datesLabel(card)].join(", ")}
            disabled={disabled} accessibilityState={{ disabled, busy: saving }}
            style={({ pressed }) => [s.action, mine ? { borderColor: colors.accent } : { backgroundColor: palette.claim },
              (pressed || (disabled && !saving)) && boardStyles.pressed]} onPress={onPress}>
            <Text style={[s.buttonText, { color: mine ? colors.accent : "#fff" }]}>
              {saving ? mine ? "Releasing..." : "Claiming..." : action}
            </Text>
          </Pressable>
        </View>
      )}
    </BoardCard>
  );
}

const s = StyleSheet.create({
  page: { flex: 1 },
  container: { flex: 1, width: "100%", maxWidth: 640, alignSelf: "center" },
  header: { paddingHorizontal: 20, paddingTop: 14 },
  filterCount: { position: "absolute", right: -3, top: -3, minWidth: 18, height: 18, borderRadius: 9,
    overflow: "hidden", fontSize: 12, fontWeight: "700", textAlign: "center", lineHeight: 18, color: "#fff" },
  message: { fontSize: 15, lineHeight: 21, paddingVertical: 12 },
  empty: { alignItems: "center", paddingTop: 50 },
  list: { paddingHorizontal: 16, paddingTop: 7, paddingBottom: 18, gap: 13 },
  caption: { fontSize: 14, lineHeight: 20, flexShrink: 1 },
  divider: { height: StyleSheet.hairlineWidth, marginTop: 2 },
  locked: { flexDirection: "row", gap: 9, alignItems: "center", paddingVertical: 4 },
  actions: { flexDirection: "row", flexWrap: "wrap", gap: 8, alignItems: "center", justifyContent: "space-between" },
  status: { fontSize: 16, fontWeight: "600" },
  action: { minHeight: 44, minWidth: 126, maxWidth: "100%", paddingHorizontal: 14, paddingVertical: 6,
    alignItems: "center", justifyContent: "center", borderRadius: 11, borderWidth: 1.5, borderColor: "transparent" },
  buttonText: { fontSize: 17, fontWeight: "700", letterSpacing: -0.3 },
});
