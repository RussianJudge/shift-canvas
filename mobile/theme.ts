import { useColorScheme } from "react-native";

const light = {
  paper: "#ffffff", ink: "#102138", muted: "#56667c", line: "#e2e7ed",
  inset: "#f0f3f6", accent: "#c8440c", keyline: "#ff601c", selected: "#0c1e36",
  DAY: "#f36219", NIGHT: "#437add", OFF: "#97a2b0",
  overtime: {
    canvas: "#f2f5fa", surface: "#ffffff", edge: "#e1e7ef", shadow: "#182e4a",
    track: "#e3e9f1", segment: "#ffffff", circle: "#f7f9fd", outline: "#cdd6e2",
    post: "#e9eef5", postText: "#293c54", claimed: "#117448", claim: "#d94b08",
    DAY: { backgroundColor: "#ffead9", color: "#ad3900" },
    NIGHT: { backgroundColor: "#deecff", color: "#0958bd" },
  },
};
const dark = {
  paper: "#0c1623", ink: "#f1f6ff", muted: "#a5b6cc", line: "#28394c",
  inset: "#1a2a3c", accent: "#ff925e", keyline: "#ff7438", selected: "#284468",
  DAY: "#ff853f", NIGHT: "#82acff", OFF: "#9cadbf",
  overtime: {
    canvas: "#07121f", surface: "#18293c", edge: "#273b50", shadow: "#000000",
    track: "#192839", segment: "#374e68", circle: "#1b2b3c", outline: "#3f5268",
    post: "#35495f", postText: "#e6effb", claimed: "#87edb3", claim: "#da4b09",
    DAY: { backgroundColor: "#45362c", color: "#ffab63" },
    NIGHT: { backgroundColor: "#233e61", color: "#a7caff" },
  },
};
export function useColors() {
  return useColorScheme() === "dark" ? dark : light;
}
