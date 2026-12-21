import Feather from "@expo/vector-icons/Feather";
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import type { MutualAction, MutualPost, MutualShifts, MutualSwap } from "../lib/mobile-mutuals";
import { BoardCard, ShiftHeading, ShiftSummary, boardStyles } from "./Board";
import { BoardSheet } from "./BoardSheet";
import { mutualHeadings, shiftDescription } from "./mutual-view";
import { teamLabel } from "./schedule-view";
import { useColors } from "./theme";

type Actions = { disabled: boolean; submit: (action: MutualAction) => void };

function Button({ title, onPress, disabled, outline, context }: {
  title: string; onPress: () => void; disabled: boolean; outline?: boolean; context?: string;
}) {
  const colors = useColors();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={context ? title + ", " + context : title}
      accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
      style={({ pressed }) => [s.button, outline ? { borderColor: colors.accent } : { backgroundColor: colors.board.claim },
        (pressed || disabled) && boardStyles.pressed]}>
      <Text style={[s.buttonText, { color: outline ? colors.accent : "#fff" }]}>{title}</Text>
    </Pressable>
  );
}

function Divider() {
  const { board } = useColors();
  return <View style={[s.divider, { backgroundColor: board.outline }]} />;
}

function Headings({ shifts }: { shifts: MutualShifts }) {
  return mutualHeadings(shifts).map(heading => <ShiftHeading key={heading.dates} {...heading} />);
}

function confirm(title: string, description: string, label: string, proceed: () => void, destructive = false) {
  Alert.alert(title, description, [
    { text: "Go back", style: "cancel" },
    { text: label, style: destructive ? "destructive" : "default", onPress: proceed },
  ]);
}

export function PostCard({ post, mine, disabled, submit, onReview, onApply }: Actions & {
  post: MutualPost; mine: boolean; onReview: () => void; onApply: () => void;
}) {
  const { board, muted } = useColors();
  const applied = !post.own && !!post.offers.length;
  const context = post.name + ", " + shiftDescription(post);
  const applications = (post.count || "No") + (post.count === 1 ? " application" : " applications");
  const headings = mutualHeadings(post);
  return (
    <BoardCard>
      {headings.slice(0, -1).map(heading => <ShiftHeading key={heading.dates} {...heading} />)}
      <ShiftSummary {...headings[headings.length - 1]} team={teamLabel(post.team)} code={post.own ? "Your post" : post.name} />
      {mine && applied && post.offers.length === 1 && (
        <Text style={[s.caption, { color: muted }]}>Your offer: {shiftDescription(post.offers[0])}</Text>
      )}
      <Divider />
      <View style={s.actions}>
        {applied ? (
          <View style={boardStyles.row}>
            <Feather name="check-circle" color={board.claimed} size={19} />
            <Text style={[s.status, { color: board.claimed }]}>Applied</Text>
          </View>
        ) : <Text style={[s.status, { color: muted }]}>{applications}</Text>}
        {post.own || post.offers.length > 1
          ? <Button title="Review" context={context} disabled={disabled} onPress={onReview} />
          : applied ? (
            <Button title="Withdraw" outline context={context} disabled={disabled}
              onPress={() => confirm("Withdraw offer?", "Your offer to " + post.name + ":\n" + shiftDescription(post.offers[0]),
                "Withdraw", () => submit({ action: "withdraw", id: post.id, offerId: post.offers[0].id }), true)} />
          ) : post.canApply ? <Button title="Apply" context={context} disabled={disabled} onPress={onApply} />
          : <Text style={[s.caption, { color: muted }]}>Not eligible</Text>}
      </View>
    </BoardCard>
  );
}

export function ReviewOffers({ post, requiresApproval, onClose, disabled, submit }: Actions & {
  post: MutualPost; requiresApproval: boolean; onClose: () => void;
}) {
  const { ink, muted, board } = useColors();
  return (
    <BoardSheet title={post.own ? "Review applications" : "Your offers"} onClose={onClose}>
      <ScrollView contentContainerStyle={s.review}>
        <Text style={[s.status, { color: muted }]}>{post.own ? "Your post" : post.name} · {teamLabel(post.team)}</Text>
        <Headings shifts={post} />
        {!post.offers.length && <Text style={[s.caption, { color: muted }]}>No applications yet.</Text>}
        {post.offers.map(offer => (
          <View key={offer.id} style={[s.offer, { backgroundColor: board.canvas }]}>
            <Text style={[s.status, { color: ink }]}>{offer.name} · {teamLabel(offer.team)}</Text>
            <Headings shifts={offer} />
            {post.own ? (
              <Button title="Accept" context={offer.name} disabled={disabled} onPress={() => confirm(
                "Accept this offer?",
                "You cover:\n" + shiftDescription(offer) + "\n\n" + offer.name + " covers:\n" + shiftDescription(post) +
                (requiresApproval ? "\n\nBoth shift leaders must approve." : "\n\nThis will update both schedules."),
                "Accept", () => submit({ action: "accept", id: post.id, offerId: offer.id }),
              )} />
            ) : (
              <Button title="Withdraw" outline disabled={disabled} onPress={() => confirm(
                "Withdraw offer?", shiftDescription(offer), "Withdraw",
                () => submit({ action: "withdraw", id: post.id, offerId: offer.id }), true,
              )} />
            )}
          </View>
        ))}
        {post.own && <Button title="Cancel posting" outline disabled={disabled} onPress={() => confirm(
          "Cancel posting?", shiftDescription(post) + "\n\nThis removes the posting and its applications.",
          "Cancel posting", () => submit({ action: "cancel", id: post.id }), true,
        )} />}
      </ScrollView>
    </BoardSheet>
  );
}

export function SwapCard({ swap, submit, disabled }: Actions & { swap: MutualSwap }) {
  const { board, muted, accent } = useColors();
  const pending = swap.status === "pending_leader_approval";
  const status = pending ? "Pending approval" : swap.status === "completed" ? "Completed" : "Accepted";
  const color = pending ? accent : swap.status === "completed" ? muted : board.claimed;
  const detail = swap.coverage.map(item => (item.worker === "You" ? "You cover" : item.worker + " covers") +
    " · " + teamLabel(item.team) + "\n" + shiftDescription(item)).join("\n\n");
  return (
    <BoardCard>
      <View style={s.actions}>
        <View style={boardStyles.row}>
          <Feather name={pending ? "clock" : "check-circle"} color={color} size={20} />
          <Text style={[s.status, { color }]}>{status}</Text>
        </View>
        <Feather name="repeat" color={muted} size={20} />
      </View>
      {swap.coverage.map((item, index) => (
        <View key={index} style={s.coverage}>
          <Divider />
          <Text style={[s.caption, { color: muted }]}>
            {item.worker === "You" ? "You cover" : item.worker + " covers"} · {teamLabel(item.team)}
          </Text>
          <Headings shifts={item} />
        </View>
      ))}
      {pending && <Divider />}
      {swap.approvals.map(item => (
        <View key={item.side} style={s.actions}>
          <Text style={[s.caption, { color: item.approved ? board.claimed : muted }]}>
            {teamLabel(item.team)} · {item.approved ? "Approved" : "Waiting"}
          </Text>
          {item.canApprove && <Button title="Approve" context={teamLabel(item.team)} disabled={disabled}
            onPress={() => confirm("Approve for " + teamLabel(item.team) + "?", detail +
              "\n\nThe swap takes effect once both teams approve.", "Approve",
            () => submit({ action: "approve", id: swap.id, side: item.side }))} />}
        </View>
      ))}
      {swap.canReject && <Button title="Reject swap" outline disabled={disabled} onPress={() => confirm(
        "Reject this swap?", detail + "\n\nThis ends the exchange for both workers.", "Reject",
        () => submit({ action: "reject", id: swap.id }), true,
      )} />}
    </BoardCard>
  );
}

const s = StyleSheet.create({
  actions: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", justifyContent: "space-between", gap: 8 },
  status: { fontWeight: "600", fontSize: 16, flexShrink: 1 },
  caption: { fontSize: 15, fontWeight: "500", flexShrink: 1 },
  divider: { height: StyleSheet.hairlineWidth, marginTop: 2 },
  button: { minHeight: 44, minWidth: 126, maxWidth: "100%", paddingHorizontal: 14, paddingVertical: 6,
    alignItems: "center", justifyContent: "center", borderRadius: 11, borderWidth: 1.5, borderColor: "transparent" },
  buttonText: { fontSize: 17, fontWeight: "700", letterSpacing: -0.3 },
  coverage: { gap: 7 },
  review: { gap: 13, paddingBottom: 16 },
  offer: { gap: 10, padding: 13, borderRadius: 14 },
});
