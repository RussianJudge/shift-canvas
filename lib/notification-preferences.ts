import "server-only";
import { revalidatePath } from "next/cache";
import { EMAILED_NOTIFICATION_TYPES } from "./notifications";
import { getSupabaseAdminClient } from "./supabase";
import type { AppSession } from "./types";

export async function setNotificationEmailPreferenceForSession(session: AppSession | null, input: {
  notificationType: string;
  subscribed: boolean;
}) {
  if (!session) {
    return { ok: false, message: "Sign in to change your notification settings." };
  }

  if (!session.employeeId) {
    return {
      ok: false,
      message: "Your account is not linked to an employee record yet, so there is nothing to notify.",
    };
  }

  if (!EMAILED_NOTIFICATION_TYPES.some((type) => type.value === input.notificationType)) {
    return { ok: false, message: "That notification type does not send email." };
  }

  const supabase = getSupabaseAdminClient();

  if (!supabase) {
    return { ok: false, message: "Supabase is not configured yet. Notification settings are unavailable." };
  }

  // A row means "email me this"; no row means no email, which is where
  // everyone starts.
  const { error } = input.subscribed
    ? await supabase
        .from("notification_email_subscriptions")
        .upsert(
          { employee_id: session.employeeId, notification_type: input.notificationType },
          { onConflict: "employee_id,notification_type", ignoreDuplicates: true },
        )
    : await supabase
        .from("notification_email_subscriptions")
        .delete()
        .eq("employee_id", session.employeeId)
        .eq("notification_type", input.notificationType);

  if (error) {
    return { ok: false, message: `Could not save your notification settings: ${error.message}` };
  }

  revalidatePath("/notifications/settings");

  return { ok: true, message: "Notification settings saved." };
}
