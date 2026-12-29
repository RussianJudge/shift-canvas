import Feather from "@expo/vector-icons/Feather";
import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import {
  ActivityIndicator, Alert, AppState, Pressable, StyleSheet, Text, View,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { siteToday, startOfWeek } from "../lib/mobile-calendar";
import type { NotificationDestination } from "../lib/mobile-notifications";
import { forgetSession, restoreSession, revokeSession } from "./api";
import { Mutuals } from "./Mutuals";
import { Notifications } from "./Notifications";
import { Overtime } from "./Overtime";
import { ScheduleBoard } from "./ScheduleBoard";
import { SignIn } from "./SignIn";
import { useColors } from "./theme";
import { useInbox } from "./useInbox";
import { clearDeviceAlerts, usePush } from "./usePush";
import { useSchedule } from "./useSchedule";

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
    void clearDeviceAlerts().catch(() => {});
    const [local, server] = await Promise.allSettled([
      forgetSession(), expired ? Promise.resolve() : revokeSession(token),
    ]);
    if (local.status === "rejected" && server.status === "rejected") {
      Alert.alert("Sign-out incomplete", "Reconnect and sign out again before sharing this device.");
    } else if (server.status === "rejected") {
      Alert.alert("Signed out on this device", "Couldn't confirm sign-out with the server. If alerts continue, disable notifications in phone settings.");
    }
  }

  return (
    <SafeAreaProvider>
      <StatusBar style="auto" />
      <SafeAreaView style={[s.screen, { backgroundColor: demo ? colors.board.canvas : colors.paper }]}
        edges={token ? ["left", "right", "bottom"] : undefined}>
        {token === undefined ? <ActivityIndicator style={s.screen} color={colors.accent} />
          : token || demo ? <Schedule token={token} onSignOut={signOut} />
          : <SignIn notice={notice} onLogin={setToken} onDemo={() => setDemo(true)} />}
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const tabs = [
  { label: "Schedule", icon: "calendar" },
  { label: "Overtime", icon: "clock" },
  { label: "Mutuals", icon: "repeat" },
  { label: "Notifications", icon: "bell" },
] as const;

function Schedule({ token, onSignOut }: { token: string | null; onSignOut: (expired?: boolean) => void }) {
  const colors = useColors();
  const today = useSiteToday();
  const [selected, setSelected] = useState<string | null>(null);
  const [tab, setTab] = useState<typeof tabs[number]["label"]>("Schedule");
  const [target, setTarget] = useState<NotificationDestination>();
  const [saving, setSaving] = useState(false);
  const onExpired = () => onSignOut(true);
  const inbox = useInbox(token, tab === "Notifications", onExpired);
  const [openInbox, setOpenInbox] = useState(false);
  const push = usePush(token, inbox.refresh, () => setOpenInbox(true), onExpired);
  useEffect(() => {
    // Finish a pending claim or swap before replacing its board.
    if (!openInbox || saving || inbox.saving) return;
    setOpenInbox(false);
    setTarget(undefined);
    if (inbox.unreadOnly) inbox.filter(false);
    else if (tab === "Notifications") void inbox.refresh();
    setTab("Notifications");
  }, [openInbox, saving, inbox, tab]);
  const date = selected ?? today;
  const start = startOfWeek(date);
  const week = useSchedule(token, start, onSignOut);
  const schedule = (
    <ScheduleBoard week={week} date={date} today={today} demo={!token}
      onSignOut={() => onSignOut()} setSelected={setSelected} />
  );
  if (!token) return schedule;
  function navigate(destination: NotificationDestination) {
    if (destination.tab === "Schedule") {
      setSelected(destination.date);
      week.setShowTeam(false);
      week.refresh();
    }
    setTarget(destination);
    setTab(destination.tab);
  }
  const boardProps = { token, onExpired, onChanged: () => {
    week.refresh();
    void inbox.refresh();
  }, onSaving: setSaving };
  return (
    <>
      <SafeAreaView edges={["top"]} style={[s.screen, { backgroundColor: colors.board.canvas }]}>
        {tab === "Schedule" && schedule}
        {tab === "Overtime" && <Overtime {...boardProps} initialMonth={target?.tab === tab ? target.month : undefined} />}
        {tab === "Mutuals" && <Mutuals {...boardProps} review={target?.tab === tab ? target : undefined} />}
        {tab === "Notifications" && <Notifications token={token} inbox={inbox} push={push} today={today}
          onExpired={onExpired} navigate={navigate} />}
      </SafeAreaView>
      <View style={[s.nav, { borderColor: colors.line }]}>
        {tabs.map(({ label, icon }) => {
          const active = tab === label;
          const badge = label === "Notifications" ? inbox.unread : 0;
          const color = active ? colors.accent : colors.muted;
          return (
            <Pressable key={label} accessibilityRole="tab" accessibilityState={{ selected: active, disabled: saving }}
              accessibilityLabel={badge ? label + ", " + badge + " unread" : label}
              disabled={saving} onPress={() => {
                if (!active) {
                  setTarget(undefined);
                  setTab(label);
                }
              }}
              style={({ pressed }) => [s.navItem, pressed && s.pressed]}>
              <View>
                <Feather name={icon} size={21} color={color} />
                {badge > 0 && <Text maxFontSizeMultiplier={1} style={[s.badge, { backgroundColor: colors.board.claim }]}>
                  {badge > 99 ? "99+" : badge}
                </Text>}
              </View>
              <Text numberOfLines={1} adjustsFontSizeToFit style={[s.caption, { color }]}>{label}</Text>
            </Pressable>
          );
        })}
      </View>
    </>
  );
}

const s = StyleSheet.create({
  nav: { flexDirection: "row", borderTopWidth: 1 },
  navItem: { flex: 1, minHeight: 60, alignItems: "center", justifyContent: "center", paddingVertical: 8, gap: 4 },
  badge: { position: "absolute", top: -6, left: 14, minWidth: 17, height: 17, paddingHorizontal: 3,
    borderRadius: 9, overflow: "hidden", color: "#fff", fontSize: 11, fontWeight: "700", lineHeight: 17, textAlign: "center" },
  screen: { flex: 1 },
  pressed: { opacity: 0.6 },
  caption: { fontSize: 13, fontWeight: "500" },
});
