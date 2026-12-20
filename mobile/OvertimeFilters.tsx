import Feather from "@expo/vector-icons/Feather";
import { useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { MobileOvertimeCard } from "../lib/mobile-overtime";
import { filterCards, postName, type Filters } from "./overtime-view";
import { useColors } from "./theme";

type Props = {
  cards: MobileOvertimeCard[];
  filters: Filters;
  onApply: (filters: Filters) => void;
  onClose: () => void;
};

function options(values: string[], selected?: string) {
  const unique = new Set(values);
  if (selected) unique.add(selected);
  return [...unique].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

export function OvertimeFilters({ cards, filters, onApply, onClose }: Props) {
  const colors = useColors();
  const { bottom } = useSafeAreaInsets();
  const [draft, setDraft] = useState(filters);
  const count = filterCards(cards, draft).length;
  const groups = [
    { key: "shiftKind", label: "Shift type", values: ["DAY", "NIGHT"] },
    { key: "team", label: "Team", values: options(cards.map(card => card.team), draft.team) },
    { key: "code", label: "Competency or time code", values: options(cards.map(card => card.code), draft.code) },
  ] as const;

  return (
    <Modal transparent animationType="fade" onRequestClose={onClose}>
      <View style={s.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} accessible={false} onPress={onClose} />
        <View accessibilityViewIsModal style={[s.sheet, { backgroundColor: colors.paper, paddingBottom: Math.max(bottom, 16) }]}>
          <View style={s.header}>
            <Text accessibilityRole="header" style={[s.title, { color: colors.ink }]}>Filter overtime</Text>
            <Pressable accessibilityRole="button" accessibilityLabel="Close filters" onPress={onClose} style={s.close}>
              <Feather name="x" size={23} color={colors.ink} />
            </Pressable>
          </View>
          <ScrollView contentContainerStyle={s.groups}>
            {groups.map(({ key, label, values }) => (
              <View key={key}>
                <Text style={[s.label, { color: colors.ink }]}>{label}</Text>
                <View style={s.choices}>
                  {[undefined, ...values].map(value => {
                    const active = draft[key] === value;
                    const name = !value ? "All" : key === "code" ? postName(value)
                      : key === "team" ? value : value === "DAY" ? "Day" : "Night";
                    return (
                      <Pressable key={value ?? ""} accessibilityRole="radio" accessibilityState={{ checked: active }}
                        accessibilityLabel={label + ": " + name} onPress={() => setDraft({ ...draft, [key]: value })}
                        style={[s.choice, { backgroundColor: active ? colors.selected : colors.inset }]}>
                        {active && <Feather name="check" size={16} color="#fff" />}
                        <Text style={[s.text, { color: active ? "#fff" : colors.ink }]}>{name}</Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>
            ))}
          </ScrollView>
          <View style={[s.actions, { borderColor: colors.line }]}>
            <Pressable accessibilityRole="button" onPress={() => setDraft({})} style={s.reset}>
              <Text style={[s.text, { color: colors.accent }]}>Clear all</Text>
            </Pressable>
            <Pressable accessibilityRole="button" onPress={() => onApply(draft)}
              style={({ pressed }) => [s.apply, { backgroundColor: colors.overtime.claim, opacity: pressed ? 0.8 : 1 }]}>
              <Text style={[s.text, { color: "#fff" }]}>Show {count} {count === 1 ? "result" : "results"}</Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}

const s = StyleSheet.create({
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(3, 12, 25, 0.5)" },
  sheet: { width: "100%", maxWidth: 640, alignSelf: "center", maxHeight: "85%",
    borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingTop: 14, paddingHorizontal: 20 },
  header: { flexDirection: "row", alignItems: "center", marginBottom: 10 },
  title: { flex: 1, fontSize: 23, fontWeight: "800", letterSpacing: -0.6 },
  close: { width: 44, height: 44, alignItems: "center", justifyContent: "center", marginRight: -10 },
  groups: { gap: 20, paddingVertical: 8, paddingBottom: 22 },
  label: { marginBottom: 9, fontSize: 16, fontWeight: "700" },
  choices: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  choice: { minHeight: 44, maxWidth: "100%", paddingHorizontal: 14, paddingVertical: 8,
    borderRadius: 12, flexDirection: "row", alignItems: "center", gap: 6 },
  text: { fontSize: 15, fontWeight: "600", flexShrink: 1 },
  actions: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 14, flexDirection: "row", gap: 18 },
  reset: { minHeight: 48, justifyContent: "center", paddingHorizontal: 8 },
  apply: { flex: 1, minHeight: 48, alignItems: "center", justifyContent: "center", borderRadius: 13 },
});
