import Feather from "@expo/vector-icons/Feather";
import { useState } from "react";
import { Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { MobileOvertimeCard } from "../lib/mobile-overtime";
import { filterCards, postName, type Filters } from "./overtime-view";
import { BoardSheet } from "./BoardSheet";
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
  const [draft, setDraft] = useState(filters);
  const count = filterCards(cards, draft).length;
  const groups = [
    { key: "shiftKind", label: "Shift type", values: ["DAY", "NIGHT"] },
    { key: "team", label: "Team", values: options(cards.map(card => card.team), draft.team) },
    { key: "code", label: "Competency or time code", values: options(cards.map(card => card.code), draft.code) },
  ] as const;

  return (
    <BoardSheet title="Filter overtime" onClose={onClose}>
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
          style={({ pressed }) => [s.apply, { backgroundColor: colors.board.claim, opacity: pressed ? 0.8 : 1 }]}>
          <Text style={[s.text, { color: "#fff" }]}>Show {count} {count === 1 ? "result" : "results"}</Text>
        </Pressable>
      </View>
    </BoardSheet>
  );
}

const s = StyleSheet.create({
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
