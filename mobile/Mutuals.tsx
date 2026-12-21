import Feather from "@expo/vector-icons/Feather";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ActivityIndicator, AppState, FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { siteToday } from "../lib/mobile-calendar";
import type { MobileMutuals, MutualAction } from "../lib/mobile-mutuals";
import { ApiError, changeMutual, loadMutuals } from "./api";
import { BoardPeriod, BoardTabs, boardStyles } from "./Board";
import { PostCard, ReviewOffers, SwapCard } from "./MutualCards";
import { MutualDates } from "./MutualDates";
import { mutualCards } from "./mutual-view";
import { useColors } from "./theme";

type Props = {
  token: string;
  review?: { year: string; postingId?: string };
  onExpired: () => void;
  onChanged: () => void;
  onSaving: (saving: boolean) => void;
};

type Sheet = { type: "create" } | { type: "review" | "apply"; id: string };

export function Mutuals({ token, review, onExpired, onChanged, onSaving }: Props) {
  const colors = useColors();
  const [year, setYear] = useState(() => review?.year ?? siteToday().slice(0, 4));
  const [snapshot, setSnapshot] = useState<MobileMutuals>();
  const [mine, setMine] = useState(!!review);
  const [sheet, setSheet] = useState<Sheet>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const writing = useRef(false);
  const read = useRef<AbortController | null>(null);
  const board = snapshot?.year === year ? snapshot : undefined;
  const post = sheet && sheet.type !== "create" ? board?.posts.find(item => item.id === sheet.id) : undefined;
  const disabled = saving || loading || !!error;
  const muted = { color: colors.muted };

  async function refresh() {
    if (writing.current) return;
    read.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    setLoading(true);
    setError("");
    try {
      const data = await loadMutuals(token, year, controller);
      if (read.current === controller) setSnapshot(data);
    } catch (cause) {
      if (read.current !== controller) return;
      if (cause instanceof ApiError && cause.status === 401) return onExpired();
      setError(cause instanceof ApiError ? cause.message : "Unable to load mutuals.");
      setSheet(undefined);
    } finally {
      if (read.current === controller) {
        read.current = null;
        setLoading(false);
      }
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
  }, [year, token]);

  function changeYear(next: number) {
    setSheet(undefined);
    setNotice("");
    setError("");
    setLoading(true);
    setYear(String(next));
  }

  async function submit(action: MutualAction) {
    if (!board || disabled || read.current || writing.current) return;
    writing.current = true;
    onSaving(true);
    setSaving(true);
    setNotice("");
    setSheet(undefined);
    const postingYear = action.action === "create" ? action.dates[0].slice(0, 4) : year;
    let saved = false;
    try {
      const message = await changeMutual(token, { ...action, year: postingYear });
      setNotice(message);
      saved = true;
      if (action.action === "create") setMine(true);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) return onExpired();
      setNotice(cause instanceof ApiError && cause.status === 409
        ? cause.message : "Couldn't confirm the change. Check My mutuals before trying again.");
    } finally {
      writing.current = false;
      setSaving(false);
      onSaving(false);
    }
    // A timed-out acceptance may still have changed both schedules. Never replay a write.
    if (action.action === "accept" || action.action === "approve") onChanged();
    if (saved && postingYear !== year) {
      setLoading(true);
      setYear(postingYear);
    } else void refresh();
  }

  const close = () => setSheet(undefined);
  const canCreate = !!board?.rotation && !disabled;
  const cards = board ? mutualCards(board, mine, review?.postingId) : [];
  const actions = { disabled, submit };
  return (
    <View style={[s.container, { backgroundColor: colors.board.canvas }]}>
      <View style={s.header}>
        <View style={boardStyles.row}>
          <Text accessibilityRole="header" style={[boardStyles.title, { color: colors.ink }]}>Mutuals</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="Create mutual posting"
            disabled={!canCreate} accessibilityState={{ disabled: !canCreate }}
            onPress={() => setSheet({ type: "create" })}
            style={({ pressed }) => [boardStyles.headerAction, { backgroundColor: colors.board.track },
              (!canCreate || pressed) && boardStyles.pressed]}>
            <Feather name="plus" size={25} color={colors.ink} />
          </Pressable>
        </View>
        <BoardTabs labels={["Open", "My mutuals"]} second={mine} disabled={saving}
          onChange={next => { setMine(next); setNotice(""); }} />
        <BoardPeriod year={year} disabled={saving || loading}
          previous={year > "2000" ? () => changeYear(Number(year) - 1) : undefined}
          next={year < "2099" ? () => changeYear(Number(year) + 1) : undefined} />
        {board && !board.rotation && <Text style={[s.message, muted]}>
          Link your account to an employee on a team to post or offer shifts.
        </Text>}
        {saving && <Text accessibilityRole="alert" style={[s.message, muted]}>Saving mutual...</Text>}
        {!!notice && <Text accessibilityRole="alert" style={[s.message, { color: colors.ink }]}>{notice}</Text>}
        {!!error && <Pressable accessibilityRole="button" onPress={() => void refresh()}>
          <Text accessibilityRole="alert" style={[s.message, { color: colors.accent }]}>{error} Retry</Text>
        </Pressable>}
      </View>
      {!board && loading && <ActivityIndicator style={s.message} color={colors.accent} />}
      {board && (
        <FlatList key={year + mine} data={cards} keyExtractor={item => item.id}
          refreshing={loading} onRefresh={() => void refresh()} contentContainerStyle={s.list}
          ListEmptyComponent={!error && !loading ? (
            <View style={s.empty}>
              <Feather name="repeat" size={28} color={colors.muted} />
              <Text style={[s.message, muted]}>{mine ? "No mutuals for you in " : "No open mutuals in "}{year}.</Text>
            </View>
          ) : undefined}
          renderItem={({ item }) => item.status === "open" ? (
            <PostCard post={item} mine={mine} {...actions} onReview={() => setSheet({ type: "review", id: item.id })}
              onApply={() => setSheet({ type: "apply", id: item.id })} />
          ) : <SwapCard swap={item} {...actions} />}
        />
      )}
      {board && sheet?.type === "review" && post && <ReviewOffers post={post} {...actions}
        requiresApproval={board.requiresApproval} onClose={close} />}
      {board && (sheet?.type === "create" || (sheet?.type === "apply" && post?.canApply)) && (
        <MutualDates board={board} post={post} disabled={disabled} onClose={close}
          onSubmit={dates => void submit(post ? { action: "apply", id: post.id, dates } : { action: "create", dates })} />
      )}
    </View>
  );
}

const s = StyleSheet.create({
  container: { flex: 1, width: "100%", maxWidth: 640, alignSelf: "center" },
  header: { paddingHorizontal: 20, paddingTop: 14 },
  message: { fontSize: 15, lineHeight: 21, paddingVertical: 10 },
  empty: { alignItems: "center", paddingTop: 50 },
  list: { paddingHorizontal: 16, paddingTop: 7, paddingBottom: 18, gap: 13 },
});
