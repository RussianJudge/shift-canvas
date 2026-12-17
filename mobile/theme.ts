import { useColorScheme } from "react-native";

const light = {
  paper: "#ffffff", ink: "#102138", muted: "#56667c", line: "#e2e7ed",
  inset: "#f0f3f6", accent: "#c8440c", keyline: "#ff601c", selected: "#0c1e36",
  DAY: "#f36219", NIGHT: "#437add", OFF: "#97a2b0",
};
const dark = {
  paper: "#0c1623", ink: "#f1f6ff", muted: "#a5b6cc", line: "#28394c",
  inset: "#1a2a3c", accent: "#ff925e", keyline: "#ff7438", selected: "#284468",
  DAY: "#ff853f", NIGHT: "#82acff", OFF: "#9cadbf",
};
export function useColors() {
  return useColorScheme() === "dark" ? dark : light;
}
