import Feather from "@expo/vector-icons/Feather";
import type { ReactNode } from "react";
import { Modal, Pressable, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useColors } from "./theme";

export function BoardSheet({ title, onClose, children }: {
  title: string; onClose: () => void; children: ReactNode;
}) {
  const colors = useColors();
  const { bottom } = useSafeAreaInsets();
  return (
    <Modal transparent animationType="fade" onRequestClose={onClose}>
      <View style={s.backdrop}>
        <Pressable style={StyleSheet.absoluteFill} accessible={false} onPress={onClose} />
        <View accessibilityViewIsModal style={[s.sheet, { backgroundColor: colors.paper, paddingBottom: Math.max(bottom, 16) }]}>
          <View style={s.header}>
            <Text accessibilityRole="header" style={[s.title, { color: colors.ink }]}>{title}</Text>
            <Pressable accessibilityRole="button" accessibilityLabel={"Close " + title} onPress={onClose} style={s.close}>
              <Feather name="x" size={23} color={colors.ink} />
            </Pressable>
          </View>
          {children}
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
});
