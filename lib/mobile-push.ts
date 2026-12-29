import "server-only";
import { NOTIFICATION_TYPES, type NotificationType } from "./notifications";
import { getSupabaseAdminClient } from "./supabase";

const titles: Record<NotificationType, string> = {
  [NOTIFICATION_TYPES.overtimePosted]: "Overtime available",
  [NOTIFICATION_TYPES.overtimeRemoved]: "Overtime no longer needed",
  [NOTIFICATION_TYPES.scheduleLoan]: "Temporary loan update",
  [NOTIFICATION_TYPES.mutualApproval]: "Mutual awaiting approval",
};

type Job = {
  job_id: string;
  lease_id: string;
  expo_token: string;
  kind: NotificationType;
  ticket_id: string | null;
  attempt: number;
};

type ExpoResult = { status?: string; id?: string; details?: { error?: string } };
type Outcome = "receipt" | "done" | "retry" | "failed" | "unregistered";

export function pushConfigured() {
  return (process.env.SCHWIFTY_PUSH_SECRET?.length ?? 0) >= 32 && process.env.VERCEL_ENV !== "preview";
}

function outcome(job: Job, status: Outcome, ticket?: string) {
  return { job_id: job.job_id, lease_id: job.lease_id, outcome: status, ticket_id: ticket ?? null };
}

function resolve(job: Job, result?: ExpoResult) {
  if (result?.status === "ok") {
    if (job.ticket_id) return outcome(job, "done");
    if (typeof result.id === "string" && result.id) return outcome(job, "receipt", result.id);
  }
  const error = result?.details?.error;
  if (error === "DeviceNotRegistered") return outcome(job, "unregistered");
  if (error === "MessageTooBig" || error === "InvalidCredentials" || error === "MismatchSenderId") {
    return outcome(job, "failed");
  }
  // A missing receipt means "not available yet", not "send it again".
  return outcome(job, !job.ticket_id && job.attempt >= 5 ? "failed" : "retry");
}

async function batch(jobs: Job[], receipts: boolean) {
  if (!jobs.length) return [];
  const path = receipts ? "getReceipts" : "send";
  const accessToken = process.env.EXPO_ACCESS_TOKEN;
  // Never put names, assignment dates, internal IDs, or an arbitrary link on
  // the lock screen. A tap opens the authenticated inbox for current details.
  const payload = receipts ? { ids: jobs.map(job => job.ticket_id) } : jobs.map(job => ({
    to: job.expo_token, title: titles[job.kind] ?? "Schwifty",
    body: "Open Schwifty to view your notification.", sound: "default",
    channelId: "schwifty-updates", ttl: 3600, data: { screen: "inbox" },
  }));

  try {
    const response = await fetch("https://exp.host/--/api/v2/push/" + path, {
      method: "POST", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { "Content-Type": "application/json", Accept: "application/json",
        ...(accessToken ? { Authorization: "Bearer " + accessToken } : {}) },
      body: JSON.stringify(payload),
    });
    if (response.ok) {
      const { data } = await response.json();
      if (receipts && data && !Array.isArray(data)) return jobs.map(job => resolve(job, data[job.ticket_id!]));
      if (!receipts && Array.isArray(data) && data.length === jobs.length) {
        return jobs.map((job, index) => resolve(job, data[index]));
      }
    } else {
      console.warn("Expo push request failed", path, response.status);
    }
  } catch {
    // Expo responses and transport errors can contain device tokens.
    console.warn("Expo push request unavailable", path);
  }
  return jobs.map(job => resolve(job));
}

export async function deliverMobilePush() {
  const db = getSupabaseAdminClient();
  if (!db) throw new Error("Push storage unavailable.");
  const { data, error } = await db.rpc("claim_mobile_push");
  if (error || !Array.isArray(data)) throw new Error("Push claim failed.");
  const jobs: Job[] = data;
  const [sent, checked] = await Promise.all([
    batch(jobs.filter(job => !job.ticket_id), false),
    batch(jobs.filter(job => job.ticket_id), true),
  ]);
  const results = [...sent, ...checked];
  if (results.length) {
    const saved = await db.rpc("finish_mobile_push", { p_results: results });
    if (saved.error) throw new Error("Push acknowledgement failed.");
  }
  const failed = results.filter(result => result.outcome === "failed").length;
  if (failed) console.warn("Expo push deliveries failed", failed);
  return { processed: results.length, failed };
}
