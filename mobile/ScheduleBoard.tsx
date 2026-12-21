import Feather from "@expo/vector-icons/Feather";
import { type ComponentRef, useRef, useState } from "react";
import {
  ActivityIndicator, Alert, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View,
} from "react-native";
import { offsetDate, selectMobileDay, type MobileSchedule, type MobileTeam } from "../lib/mobile-calendar";
import { formatPersonalDate, getShiftLabel } from "../lib/personal-schedule";
import { BoardCard, BoardPeriod, BoardTabs, PostChip, ShiftSummary, boardStyles } from "./Board";
import { BoardSheet } from "./BoardSheet";
import { dateRange } from "./board-view";
import { scheduleCard, scheduleShift, teamLabel } from "./schedule-view";
import { useColors } from "./theme";
import type { useSchedule } from "./useSchedule";

const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const dayHeading = new Intl.DateTimeFormat("en-US", {
  weekday: "long", month: "short", day: "numeric", timeZone: "UTC",
});

type Props = {
  week: ReturnType<typeof useSchedule>;
  date: string;
  today: string;
  demo: boolean;
  onSignOut: () => void;
  setSelected: (date: string | null) => void;
};

export function ScheduleBoard({ week, date, today, demo, onSignOut, setSelected }: Props) {
  const { data, error, refreshing, refresh, hasPersonal, showTeam, teams, activeId } = week;
  const colors = useColors();
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const teamName = data?.teamName && teamLabel(data.teamName);
  const accent = { color: colors.accent };

  function account() {
    Alert.alert(week.displayName || "Account", week.homeName ? teamLabel(week.homeName) : undefined, [
      { text: "Cancel", style: "cancel" },
      { text: demo ? "Exit demo" : "Sign out", style: "destructive", onPress: onSignOut },
    ]);
  }

  function selectDate(next: string) {
    setSelected(next === today ? null : next);
    scroll.current?.scrollTo({ y: 0 });
  }

  return (
    <ScrollView ref={scroll} contentContainerStyle={s.page}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.accent} />}>
      <View style={s.inset}>
        <View style={boardStyles.row}>
          <Text accessibilityRole="header" style={[boardStyles.title, { color: colors.ink }]}>Schedule</Text>
          {demo && <Text style={[s.caption, accent]}>Demo</Text>}
          <Pressable accessibilityRole="button" accessibilityLabel={demo ? "Account, exit demo" : "Account, sign out"}
            onPress={account} style={({ pressed }) => [
              boardStyles.headerAction, { backgroundColor: colors.board.track }, pressed && boardStyles.pressed,
            ]}>
            <Feather name="user" size={24} color={colors.ink} />
          </Pressable>
        </View>
        {hasPersonal && <BoardTabs labels={["My schedule", "Team"]} second={showTeam} onChange={week.setShowTeam} />}
        {!hasPersonal && !!teams.length && <View style={s.teamOnly} />}
        {showTeam && teams.length > 1 && <TeamPicker teams={teams} activeId={activeId} onSelect={week.selectTeam} />}
        {!!error && (
          <Pressable accessibilityRole="button" onPress={refresh}>
            <Text accessibilityRole="alert" style={[s.message, accent]}>
              {data ? "Showing your last schedule. " : ""}{error} Retry
            </Text>
          </Pressable>
        )}
        {!data && !error && <ActivityIndicator style={s.message} color={colors.accent} />}
        {data && !teamName && <Text style={[s.message, { color: colors.muted }]}>
          No team is assigned to your account. Contact your schedule leader.
        </Text>}
      </View>
      {data && teamName && (
        <Calendar data={data} date={date} today={today} teamName={teamName}
          showTeam={showTeam} selectDate={selectDate} />
      )}
      {data && <Text style={[s.footer, { color: colors.muted }]}>
        {demo ? "Sample schedule" : "Pull down to refresh"} · Edmonton time
      </Text>}
    </ScrollView>
  );
}

function TeamPicker({ teams, activeId, onSelect }: {
  teams: MobileTeam[]; activeId?: string | null; onSelect: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const { board, ink, muted, accent } = useColors();
  const selected = teams.find(team => team.id === activeId);
  const label = selected ? teamLabel(selected.name) : "Choose team";
  return (
    <>
      <Pressable accessibilityRole="button" accessibilityLabel={"Choose team, " + label}
        accessibilityState={{ expanded: open }} onPress={() => setOpen(true)}
        style={({ pressed }) => [s.picker, { backgroundColor: board.surface, borderColor: board.outline },
          pressed && boardStyles.pressed]}>
        <Feather name="users" size={19} color={muted} />
        <Text style={[s.teamLabel, { color: ink }]}>{label}</Text>
        <Feather name="chevron-down" size={21} color={ink} />
      </Pressable>
      {open && (
        <BoardSheet title="Choose team" onClose={() => setOpen(false)}>
          <ScrollView contentContainerStyle={s.options}>
            {teams.map(team => {
              const checked = team.id === activeId;
              return (
                <Pressable key={team.id} accessibilityRole="radio" accessibilityState={{ checked }}
                  onPress={() => { setOpen(false); onSelect(team.id); }}
                  style={({ pressed }) => [s.choice, (checked || pressed) && { backgroundColor: board.track }]}>
                  <Text style={[s.teamLabel, { color: ink }]}>{teamLabel(team.name)}</Text>
                  {checked && <Feather name="check" size={21} color={accent} />}
                </Pressable>
              );
            })}
          </ScrollView>
        </BoardSheet>
      )}
    </>
  );
}

function Calendar({ data, date, today, teamName, showTeam, selectDate }: {
  data: MobileSchedule; date: string; today: string; teamName: string; showTeam: boolean;
  selectDate: (next: string) => void;
}) {
  const colors = useColors();
  const { week, day, upcoming, team, teamShift } = selectMobileDay(data, date);
  const ink = { color: colors.ink };
  const muted = { color: colors.muted };
  const summary = showTeam
    ? { team: teamName, rosterSize: team.length, shiftKind: teamShift, badge: teamShift && getShiftLabel(teamShift) }
    : scheduleCard(day, teamName);

  return (
    <>
      <View style={s.inset}>
        <BoardPeriod month={date.slice(0, 7)} onToday={() => selectDate(today)}
          previous={() => selectDate(offsetDate(date, -7))} next={() => selectDate(offsetDate(date, 7))} />
      </View>
      <View style={s.week}>
        {week.map((entry, index) => {
          const active = entry.date === date;
          const mark = showTeam || active ? null : scheduleShift(entry);
          return (
            <Pressable key={entry.date} accessibilityRole="button"
              accessibilityLabel={formatPersonalDate(entry.date) + (showTeam ? "" : ", " + entry.shiftLabel)}
              accessibilityState={{ selected: active }} onPress={() => selectDate(entry.date)}
              style={({ pressed }) => [s.day, active && { backgroundColor: colors.board.claim }, pressed && boardStyles.pressed]}>
              <Text style={[s.weekday, active ? s.white : ink]}>{weekdays[index]}</Text>
              <Text style={[s.number, active ? s.white : entry.date === today ? { color: colors.accent } : ink]}>
                {Number(entry.date.slice(-2))}
              </Text>
              <View style={[s.dot, { backgroundColor: mark === "DAY" || mark === "NIGHT" ? colors[mark] : "transparent" }]} />
            </Pressable>
          );
        })}
      </View>
      <BoardCard>
        <ShiftSummary dates={dayHeading.format(new Date(date + "T00:00:00Z"))} {...summary} />
      </BoardCard>
      <View style={[s.listTitle, s.inset]}>
        <Text accessibilityRole="header" style={[s.heading, ink]}>{showTeam ? "Team roster" : "Coming up"}</Text>
        {!showTeam && <Text style={[s.caption, muted]}>Next 2 weeks</Text>}
      </View>
      {showTeam ? (
        <BoardCard>
          <View>
            {!team.length && <Text style={muted}>No one on the roster for this date.</Text>}
            {team.map(({ name, role, code }, index) => (
              <View key={name + index} style={[s.person, index > 0 && { borderTopWidth: 1, borderColor: colors.board.outline }]}>
                <View style={s.description}>
                  <Text style={[s.name, ink]}>{name}</Text>
                  {!!role && <Text style={[s.role, muted]}>{role}</Text>}
                </View>
                {code ? <PostChip code={code} /> : <Text style={muted}>Unassigned</Text>}
              </View>
            ))}
          </View>
        </BoardCard>
      ) : (
        <View style={s.list}>
          {!upcoming.length && <Text style={[s.inset, muted]}>No upcoming assignments in the next two weeks.</Text>}
          {upcoming.map(entry => (
            <Pressable key={entry.startDate} accessibilityRole="button" accessibilityHint="Show the first day of this assignment"
              onPress={() => selectDate(entry.startDate)} style={({ pressed }) => pressed && boardStyles.pressed}>
              <BoardCard>
                <ShiftSummary dates={dateRange(entry.startDate, entry.endDate)} {...scheduleCard(entry, teamName)} />
              </BoardCard>
            </Pressable>
          ))}
        </View>
      )}
    </>
  );
}

const s = StyleSheet.create({
  page: { width: "100%", maxWidth: 640, alignSelf: "center", paddingHorizontal: 16, paddingTop: 14, paddingBottom: 18 },
  inset: { marginHorizontal: 4 },
  teamOnly: { marginTop: 14 },
  picker: { flexDirection: "row", gap: 10, alignItems: "center", paddingHorizontal: 14, paddingVertical: 10,
    minHeight: 46, borderWidth: 1, borderRadius: 13, marginBottom: 9 },
  teamLabel: { fontSize: 17, fontWeight: "700", flex: 1, letterSpacing: -0.3 },
  options: { gap: 4, paddingBottom: 8 },
  choice: { flexDirection: "row", alignItems: "center", paddingHorizontal: 14, paddingVertical: 12,
    borderRadius: 12, minHeight: 50 },
  message: { paddingVertical: 20, fontSize: 16, lineHeight: 22 },
  week: { flexDirection: "row", marginTop: 4, marginBottom: 18 },
  day: { flex: 1, alignItems: "center", paddingTop: 6, gap: 3, borderRadius: 12 },
  weekday: { fontSize: 14, fontWeight: "500" },
  number: { fontSize: 20, fontWeight: "800", fontVariant: ["tabular-nums"] },
  dot: { width: 7, height: 7, marginTop: 3, borderRadius: 4 },
  white: { color: "#fff" },
  listTitle: { flexDirection: "row", alignItems: "center", marginTop: 23, marginBottom: 12 },
  heading: { flex: 1, fontSize: 22, fontWeight: "800", letterSpacing: -0.55 },
  caption: { fontSize: 15, fontWeight: "600" },
  list: { gap: 13 },
  person: { flexDirection: "row", alignItems: "center", gap: 12, minHeight: 46, paddingVertical: 8 },
  description: { flex: 1, gap: 2 },
  name: { fontSize: 18, fontWeight: "700", letterSpacing: -0.35 },
  role: { fontSize: 13 },
  footer: { fontSize: 12, marginTop: 20, textAlign: "center" },
});
