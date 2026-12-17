import Feather from "@expo/vector-icons/Feather";
import { useRef, useState } from "react";
import {
  ActivityIndicator, Image, KeyboardAvoidingView, Platform, Pressable, ScrollView,
  StyleSheet, Text, TextInput, View,
} from "react-native";
import { ApiError, hasApi, login } from "./api";
import { useColors } from "./theme";

export function SignIn({ notice, onLogin, onDemo }: {
  notice: string; onLogin: (token: string) => void; onDemo: () => void;
}) {
  const colors = useColors();
  const passwordInput = useRef<React.ComponentRef<typeof TextInput>>(null);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(notice);
  const ink = { color: colors.ink };
  const field = [s.field, { borderColor: colors.line, backgroundColor: colors.inset }];
  async function submit() {
    if (busy || !hasApi) return;
    if (!email.trim() || !password) {
      setError("Enter your email and password.");
      return;
    }
    setBusy(true);
    setError("");
    try {
      onLogin(await login(email, password));
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : "Sign-in failed. Please try again.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <KeyboardAvoidingView style={s.screen} behavior={Platform.OS === "ios" ? "padding" : undefined}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={s.page}>
        <View style={s.brand}>
          <Image source={require("./assets/icon.png")} style={s.logo} />
          <Text style={[s.name, ink]}>Schwifty</Text>
        </View>
        <Text accessibilityRole="header" style={[s.title, ink]}>Sign in</Text>
        <Text style={[s.subtitle, { color: colors.muted }]}>
          {hasApi ? "Use your Schwifty account to see your schedule." : "Live sign-in needs a configured Schwifty server."}
        </Text>
        <Text style={[s.label, ink]}>Email</Text>
        <TextInput accessibilityLabel="Email" autoCapitalize="none" autoCorrect={false}
          keyboardType="email-address" autoComplete="email" value={email} editable={hasApi && !busy}
          onChangeText={setEmail} onSubmitEditing={() => passwordInput.current?.focus()}
          returnKeyType="next" style={[field, s.input, ink]} />
        <Text style={[s.label, ink]}>Password</Text>
        <View style={field}>
          <TextInput ref={passwordInput} accessibilityLabel="Password" secureTextEntry={!visible}
            autoCapitalize="none" autoCorrect={false} autoComplete="current-password"
            value={password} onChangeText={setPassword} editable={hasApi && !busy}
            style={[s.input, s.screen, ink]} returnKeyType="go" onSubmitEditing={submit} />
          <Pressable accessibilityLabel={visible ? "Hide password" : "Show password"} accessibilityRole="button"
            style={s.eye} onPress={() => setVisible(!visible)}>
            <Feather name={visible ? "eye-off" : "eye"} size={19} color={colors.muted} />
          </Pressable>
        </View>
        {error ? <Text accessibilityRole="alert" style={[s.error, { color: colors.accent }]}>{error}</Text> : null}
        <Pressable accessibilityRole="button" disabled={!hasApi || busy} onPress={submit}
          style={({ pressed }) => [s.submit, (!hasApi || pressed) && s.pressed]}>
          {busy ? <ActivityIndicator color="#fff" /> : <Text style={s.button}>Sign in</Text>}
        </Pressable>
        {__DEV__ && (
          <Pressable accessibilityRole="button" disabled={busy} style={s.demo} onPress={onDemo}>
            <Text style={[s.label, { color: colors.accent }]}>Explore demo schedule</Text>
          </Pressable>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const s = StyleSheet.create({
  screen: { flex: 1 },
  page: { flexGrow: 1, width: "100%", maxWidth: 480, alignSelf: "center", padding: 26, justifyContent: "center" },
  brand: { flexDirection: "row", alignItems: "center", gap: 11, marginBottom: 36 },
  logo: { width: 42, height: 42, borderRadius: 10 },
  name: { fontSize: 24, fontWeight: "800", letterSpacing: -0.7 },
  title: { fontSize: 32, fontWeight: "800", letterSpacing: -1 },
  subtitle: { fontSize: 16, marginVertical: 9, lineHeight: 23 },
  label: { marginTop: 18, marginBottom: 7, fontSize: 15, fontWeight: "600" },
  field: { flexDirection: "row", alignItems: "center", borderWidth: 1, borderRadius: 10 },
  input: { minHeight: 52, paddingHorizontal: 14, fontSize: 17 },
  eye: { width: 46, minHeight: 48, alignItems: "center", justifyContent: "center" },
  error: { marginTop: 14, fontSize: 15, lineHeight: 21 },
  submit: { minHeight: 52, marginTop: 26, borderRadius: 10, backgroundColor: "#c8440c", justifyContent: "center", alignItems: "center" },
  button: { fontSize: 17, fontWeight: "700", color: "#fff" },
  pressed: { opacity: 0.75 },
  demo: { alignSelf: "center", minHeight: 48 },
});
