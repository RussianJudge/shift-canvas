import Feather from "@expo/vector-icons/Feather";
import { StatusBar } from "expo-status-bar";
import { type ComponentRef, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator, Alert, AppState, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import {
  formatPersonalDate, formatRelativeDay, formatUpcomingDayNumbers, formatUpcomingWeekdays,
} from "../lib/personal-schedule";
import { formatMonthLabel } from "../lib/scheduling";
import { offsetDate, siteToday, startOfWeek, selectMobileDay, type MobileSchedule } from "../lib/mobile-calendar";
import { forgetSession, restoreSession, revokeSession } from "./api";
import { Overtime } from "./Overtime";
import { SignIn } from "./SignIn";
import { useColors } from "./theme";
import { useSchedule } from "./useSchedule";

const shiftIcons = { DAY: "sun", NIGHT: "moon", OFF: "coffee" } as const;
const postColors: Record<string, [string, string]> = {
  amber: ["#fff0ca", "#85520b"], teal: ["#daf4eb", "#116657"],
  violet: ["#efe9ff", "#593499"], blue: ["#e0efff", "#2059a0"],
  orange: ["#ffebda", "#943b12"], rose: ["#ffe8ee", "#982c4d"],
  slate: ["#ecf0f4", "#475c71"],
};

function PostCode({ code, token }: { code: string; token: string }) {
  const [backgroundColor, color] = postColors[token] ?? postColors.slate;
  return <Text style={[s.pill, { backgroundColor, color }]}>{code}</Text>;
}

function useSiteToday() {
  const [today, setToday] = useState(siteToday);
  useEffect(() => {
    const update = () => setToday(siteToday());
    const timer = setInterval(update, 60_000);
    const subscription = AppState.addEventListener("change", state => {
      if (state === "active") update();
    });
    return () => {
      clearInterval(timer);
      subscription.remove();
    };
  }, []);
  return today;
}

export default function App() {
  const colors = useColors();
  const [token, setToken] = useState<string | null>();
  const [notice, setNotice] = useState("");
  const [demo, setDemo] = useState(false);

  useEffect(() => {
    restoreSession().then(setToken).catch(() => {
      setNotice("Please sign in again.");
      setToken(null);
    });
  }, []);

  async function signOut(expired = false) {
    setDemo(false);
    setNotice(expired ? "Your session has ended. Please sign in again." : "");
    setToken(null);
    if (!token) return;
    const [local, server] = await Promise.allSettled([
      forgetSession(), expired ? Promise.resolve() : revokeSession(token),
    ]);
    if (local.status === "rejected" && server.status === "rejected") {
      Alert.alert("Sign-out incomplete", "Reconnect and sign out again before sharing this device.");
    } else if (server.status === "rejected") {
      Alert.alert("Signed out on this device", "Couldn't confirm sign-out with the server.");
    }
  }

  return (
    <SafeAreaProvider>
      <StatusBar style="auto" />
      <SafeAreaView style={[s.screen, { backgroundColor: colors.paper }]}
        edges={token ? ["left", "right", "bottom"] : undefined}>
        {token === undefined ? <ActivityIndicator style={s.screen} color={colors.accent} />
          : token || demo ? <Schedule token={token} onSignOut={signOut} />
          : <SignIn notice={notice} onLogin={setToken} onDemo={() => setDemo(true)} />}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

function Schedule({ token, onSignOut }: { token: string | null; onSignOut: (expired?: boolean) => void }) {
  const colors = useColors();
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const today = useSiteToday();
  const [selected, setSelected] = useState<string | null>(null);
  const [teamTabSelected, setShowTeam] = useState(false);
  const [overtime, setOvertime] = useState(false);
  const [saving, setSaving] = useState(false);
  const date = selected ?? today;
  const start = startOfWeek(date);
  const { data, error, refreshing, refresh } = useSchedule(token, start, onSignOut);
  const teamName = data?.teamName && (/^\d+$/.test(data.teamName) ? "Shift " + data.teamName : data.teamName);
  const schedule = (
    <ScrollView ref={scroll} contentContainerStyle={s.page}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={refresh} tintColor={colors.accent} />}>
      <View style={s.row}>
        <Text accessibilityRole="header" style={[s.title, { color: colors.ink }]}>Schedule</Text>
        {!token && <Text style={[s.pill, { color: colors.accent, backgroundColor: colors.inset }]}>Demo</Text>}
        <Pressable accessibilityRole="button" style={s.today} onPress={() => onSignOut()}>
          <Text style={[s.tabLabel, { color: colors.accent }]}>{token ? "Sign out" : "Exit demo"}</Text>
        </Pressable>
      </View>
      {data && <Text style={[s.subtitle, { color: colors.muted }]}>{[data.displayName, teamName].filter(Boolean).join(" · ")}</Text>}
      {error ? (
        <Pressable accessibilityRole="button" onPress={refresh} style={s.message}>
          <Text accessibilityRole="alert" style={[s.tabLabel, { color: colors.accent }]}>
            {data ? "Showing your last schedule. " : ""}{error} Retry
          </Text>
        </Pressable>
      ) : null}
      {!data && !error && <ActivityIndicator style={s.message} color={colors.accent} />}
      {data && !teamName && <Text style={[s.message, { color: colors.muted }]}>No team is assigned to your account. Contact your schedule leader.</Text>}
      {data && teamName && (
        <Calendar data={data} date={date} today={today} teamName={teamName}
          showTeam={teamTabSelected || !data.personal} setShowTeam={setShowTeam}
          setSelected={next => {
            setSelected(next);
            scroll.current?.scrollTo({ y: 0 });
          }} />
      )}
      {data && <Text style={[s.footer, { color: colors.muted }]}>{token ? "Pull down to refresh" : "Sample schedule"} · Edmonton time</Text>}
    </ScrollView>
  );
  if (!token) return schedule;
  return (
    <>
      <SafeAreaView edges={["top"]} style={[s.screen, overtime && { backgroundColor: colors.overtime.canvas }]}>
        {overtime
          ? <Overtime token={token} onExpired={() => onSignOut(true)} onChanged={refresh} onSaving={setSaving} />
          : schedule}
      </SafeAreaView>
      <View style={[s.nav, { borderColor: colors.line }]}>
        {(["Schedule", "Overtime"] as const).map(label => {
          const active = overtime === (label === "Overtime");
          const color = active ? colors.accent : colors.muted;
          return (
            <Pressable key={label} accessibilityRole="tab" accessibilityState={{ selected: active, disabled: saving }}
              disabled={saving} onPress={() => setOvertime(label === "Overtime")}
              style={({ pressed }) => [s.navItem, pressed && s.pressed]}>
              <Feather name={label === "Overtime" ? "clock" : "calendar"} size={21} color={color} />
              <Text style={[s.caption, { color }]}>{label}</Text>
            </Pressable>
          );
        })}
      </View>
    </>
  );
}

function Calendar({ data, date, today, teamName, showTeam, setShowTeam, setSelected }: {
  data: MobileSchedule; date: string; today: string; teamName: string; showTeam: boolean;
  setShowTeam: (team: boolean) => void; setSelected: (date: string | null) => void;
}) {
  const colors = useColors();
  const { week, day, upcoming, team } = selectMobileDay(data, date);
  const ink = { color: colors.ink };
  const muted = { color: colors.muted };
  const accent = { color: colors.accent };
  const divider = { borderColor: colors.line };

  return (
    <>
      {data.personal &&
      <View style={[s.tabs, { backgroundColor: colors.inset }]}>
        {[false, true].map(teamTab => {
          const active = teamTab === showTeam;
          return (
            <Pressable
              key={String(teamTab)}
              accessibilityRole="tab"
              accessibilityState={{ selected: active }}
              onPress={() => setShowTeam(teamTab)}
              style={({ pressed }) => [s.tab, active && { backgroundColor: colors.paper }, pressed && s.pressed]}
            >
              <Feather name={teamTab ? "users" : "user"} size={20} color={active ? colors.keyline : colors.muted} />
              <Text style={[s.tabLabel, active ? ink : muted]}>{teamTab ? "Team" : "My schedule"}</Text>
            </Pressable>
          );
        })}
      </View>}

      <View style={s.row}>
        <Text style={[s.heading, ink]}>{formatMonthLabel(date.slice(0, 7))}</Text>
        <Pressable accessibilityRole="button" style={s.today} onPress={() => setSelected(null)}>
          <Text style={[s.tabLabel, accent]}>Today</Text>
        </Pressable>
        {[-7, 7].map(delta => (
          <Pressable
            key={delta}
            accessibilityLabel={delta < 0 ? "Previous week" : "Next week"}
            accessibilityRole="button"
            style={({ pressed }) => [s.arrow, pressed && s.pressed]}
            onPress={() => setSelected(offsetDate(date, delta))}
          >
            <View style={[s.circle, { backgroundColor: colors.inset }]}>
              <Feather name={delta < 0 ? "chevron-left" : "chevron-right"} size={20} color={colors.ink} />
            </View>
          </Pressable>
        ))}
      </View>
      <View style={[s.week, divider]}>
        {week.map(entry => {
          const active = entry.date === date;
          return (
            <Pressable
              key={entry.date}
              accessibilityRole="button"
              accessibilityLabel={formatPersonalDate(entry.date) + (showTeam ? "" : ", " + entry.shiftLabel)}
              accessibilityState={{ selected: active }}
              onPress={() => setSelected(entry.date === today ? null : entry.date)}
              style={({ pressed }) => [s.day, active && { backgroundColor: colors.selected }, pressed && s.pressed]}
            >
              <Text style={[s.weekday, active ? s.white : muted]}>{formatUpcomingWeekdays(entry.date, entry.date)}</Text>
              <Text style={[s.number, active ? s.white : entry.date === today ? accent : ink]}>{Number(entry.date.slice(-2))}</Text>
              <View style={[s.dot, { backgroundColor: showTeam || !entry.code ? "transparent" : colors[entry.shiftKind] }]} />
            </Pressable>
          );
        })}
      </View>

      <View style={[s.detail, { borderLeftColor: colors.keyline }]}>
        <View style={s.row}>
          <Text style={[s.eyebrow, muted]}>{showTeam ? "TEAM SCHEDULE" : "MY SCHEDULE"}</Text>
          <Text style={[s.caption, accent]}>{formatRelativeDay(date, today)}</Text>
        </View>
        <Text style={[s.fullDate, ink]}>{formatPersonalDate(date)}</Text>
        <View style={s.row}>
          <Text style={[s.shift, ink]}>{showTeam ? teamName : day.shiftLabel}</Text>
          {showTeam ? <Feather name="users" size={26} color={colors.muted} /> :
            day.code ? <Feather name={shiftIcons[day.shiftKind]} size={29} color={colors[day.shiftKind]} /> : null}
        </View>
        <View style={s.assignment}>
          {showTeam ? (
            <Text style={[s.tabLabel, muted]}>{team.length} on the roster</Text>
          ) : (
            <>
              {day.code ? <PostCode code={day.code} token={day.colorToken} /> : null}
              <Text style={[s.tabLabel, muted]}>{day.detail}</Text>
            </>
          )}
        </View>
      </View>

      <View style={[s.listTitle, divider]}>
        <Text accessibilityRole="header" style={[s.heading, ink]}>{showTeam ? "Team roster" : "Coming up"}</Text>
        <Text style={[s.caption, muted]}>{showTeam ? teamName : "Next 2 weeks"}</Text>
      </View>
      {!showTeam && !upcoming.length && <Text style={[s.message, muted]}>No upcoming assignments in the next two weeks.</Text>}
      {showTeam ? team.map(({ name, role, code, colorToken }, index) => (
        <View key={name + index} style={[s.item, divider]}>
          <View style={s.description}>
            <Text style={[s.label, ink]}>{name}</Text>
            <Text style={[s.caption, muted]}>{role}</Text>
          </View>
          {code ? <PostCode code={code} token={colorToken} /> : <Text style={muted}>Unassigned</Text>}
        </View>
      )) : upcoming.map(entry => (
        <Pressable
          key={entry.startDate}
          accessibilityRole="button"
          accessibilityLabel={[formatPersonalDate(entry.startDate), entry.shiftLabel, entry.code].join(", ")}
          onPress={() => setSelected(entry.startDate)}
          style={({ pressed }) => [s.item, divider, pressed && s.pressed]}
        >
          <View style={[s.dates, divider]}>
            <Text style={[s.weekday, muted]}>{formatUpcomingWeekdays(entry.startDate, entry.endDate)}</Text>
            <Text style={[s.number, ink]}>{formatUpcomingDayNumbers(entry.startDate, entry.endDate)}</Text>
          </View>
          <PostCode code={entry.code} token={entry.colorToken} />
          <View style={s.assignment}>
            <Feather name={shiftIcons[entry.shiftKind]} size={17} color={colors[entry.shiftKind]} />
            <Text style={[s.tabLabel, ink]}>{entry.shiftLabel}</Text>
          </View>
          <Feather name="chevron-right" color={colors.muted} size={16} />
        </Pressable>
      ))}
    </>
  );
}

const s = StyleSheet.create({
  nav: { flexDirection: "row", borderTopWidth: 1 },
  navItem: { flex: 1, minHeight: 58, alignItems: "center", justifyContent: "center", paddingVertical: 7, gap: 4 },
  message: { paddingVertical: 24, fontSize: 16, lineHeight: 22 },
  screen: { flex: 1 },
  page: { width: "100%", maxWidth: 640, alignSelf: "center", paddingHorizontal: 18, paddingVertical: 16 },
  row: { flexDirection: "row", alignItems: "center" },
  title: { flex: 1, fontWeight: "800", fontSize: 30, letterSpacing: -1 },
  subtitle: { fontSize: 14, marginTop: 4 },
  pill: { fontSize: 12, fontWeight: "700", borderRadius: 7, paddingVertical: 5, paddingHorizontal: 9, textAlign: "center" },
  tabs: { flexDirection: "row", padding: 4, borderRadius: 10, marginTop: 16, marginBottom: 10 },
  tab: { flex: 1, flexDirection: "row", gap: 8, minHeight: 40, alignItems: "center", justifyContent: "center", borderRadius: 7 },
  tabLabel: { fontSize: 14, flexShrink: 1, fontWeight: "600" },
  heading: { flex: 1, fontSize: 19, fontWeight: "700", letterSpacing: -0.5 },
  today: { minHeight: 44, paddingHorizontal: 7, justifyContent: "center" },
  arrow: { height: 44, width: 44, alignItems: "center", justifyContent: "center" },
  circle: { width: 34, height: 34, alignItems: "center", justifyContent: "center", borderRadius: 17 },
  week: { flexDirection: "row", marginTop: 3, paddingBottom: 12, borderBottomWidth: 1 },
  day: { flex: 1, alignItems: "center", justifyContent: "center", gap: 5, paddingVertical: 10, borderRadius: 7 },
  weekday: { fontSize: 10, fontWeight: "600" },
  number: { fontSize: 18, fontWeight: "700", fontVariant: ["tabular-nums"] },
  dot: { width: 7, height: 7, borderRadius: 4 },
  white: { color: "#fff" },
  pressed: { opacity: 0.6 },
  detail: { borderLeftWidth: 3, marginVertical: 15, gap: 6, paddingVertical: 4, paddingLeft: 14, paddingRight: 4 },
  eyebrow: { flex: 1, fontSize: 11, fontWeight: "600", letterSpacing: 0.5 },
  fullDate: { fontSize: 17, fontWeight: "600" },
  shift: { flex: 1, fontSize: 27, fontWeight: "800", letterSpacing: -0.8 },
  assignment: { flex: 1, flexDirection: "row", alignItems: "center", gap: 9, minHeight: 28 },
  listTitle: { flexDirection: "row", alignItems: "center", borderTopWidth: 1, paddingTop: 17, paddingBottom: 10 },
  item: { flexDirection: "row", alignItems: "center", gap: 13, minHeight: 66, paddingVertical: 10, borderTopWidth: 1 },
  dates: { width: 74, gap: 3, borderRightWidth: 1, paddingRight: 4 },
  description: { flex: 1, gap: 4 },
  label: { fontSize: 16, fontWeight: "600" },
  caption: { fontSize: 13, fontWeight: "500" },
  footer: { fontSize: 12, marginVertical: 14 },
});
