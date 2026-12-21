import "server-only";
import { revalidatePath } from "next/cache";
import { after } from "next/server";
import type { AppSession, SchedulerSnapshot } from "@/lib/types";
import type { getSupabaseAdminClient } from "@/lib/supabase";
import { getSessionScope, toDatabaseScope, type ActionScope, type ScopedDatabaseRow } from "@/lib/action-scope";
import { getEmployeeContactsByIds, getLeaderEmployeeIdsForSchedules, getScheduleReferenceSnapshot, readNotificationEmailSubscriptions } from "@/lib/data";
import { getCurrentDateKey, getMonthDays, shiftForDate } from "@/lib/scheduling";
import { sendNotificationEmails } from "@/lib/email";
import { buildOvertimeCoverageIndex, resolveClaimCoverageCompetencyId } from "@/lib/overtime";
import { restoreSwappedAssignmentsForClaims, clearClaimantAssignmentsForClaims } from "@/lib/overtime-actions";
import {
  selectEmailRecipients,
  type EmployeeContact,
  type NotificationEmailCandidate,
} from "@/lib/notification-email";
import {
  buildOvertimeConflicts,
  canBeNotifiedAboutPosting,
} from "@/lib/overtime-eligibility";
import { buildOvertimeAssignmentCounts } from "@/lib/overtime-indexes";
import {
  buildOvertimePostingNotification,
  buildOvertimePostingNotificationId,
  buildOvertimeRemovedNotificationId,
  buildMutualApprovalNotification,
  buildMutualApprovalNotificationPrefix,
  buildShortfallNotification,
  buildShortfallNotificationIdPrefix,
  EMAILED_NOTIFICATION_TYPES,
  NOTIFICATION_TYPES,
} from "@/lib/notifications";
import { findOvertimeShortfalls, groupShortfallNotices } from "@/lib/overtime-shortfalls";

type SupabaseAdminClient = NonNullable<ReturnType<typeof getSupabaseAdminClient>>;
export type RemovedOvertimeClaimNotification = {
  claimId: string;
  employeeId: string;
  scheduleName: string;
  assignmentLabel: string;
  date: string;
  scope: ActionScope;
};

export function isOvertimeGeneratedAssignment(notes: string | null | undefined) {
  return notes?.startsWith("OT|") ?? false;
}

export function isMutualGeneratedAssignment(notes: string | null | undefined) {
  return notes?.startsWith("MUT|") ?? false;
}

/**
 * A release sweep can touch a whole month at once — unmarking a completed set,
 * or dropping one competency from one person. In-app that is just a list; as
 * email it is a mail-out nobody asked for, so past this point the sweep tells
 * people in the app only.
 */
const MAX_OVERTIME_REMOVED_EMAILS_PER_SWEEP = 25;

/**
 * The snapshot shape the stale-overtime sweep and the shortfall reconcile both
 * request, so that within one save they share a single load.
 *
 * It is the union of what each needs: the sweep would manage with a month
 * window and no employee competencies, but asking for the wider shape once
 * costs less than loading twice. `getScheduleReferenceSnapshot` keys its cache
 * on the options, so these must stay identical to keep sharing.
 */
const SHARED_SNAPSHOT_OPTIONS = {
  includeEmployeeCompetencies: true,
  includeCompetencies: true,
  includeTimeCodes: true,
  includeSubSchedules: false,
  includeAssignments: true,
  includeSubScheduleAssignments: true,
  includeOvertimeClaims: true,
  // Removal notices use the claim's scope, not the editing admin's home area.
  includeOvertimeClaimScope: true,
  includeManualOvertimePostings: true,
  includeCompletedSets: true,
  assignmentWindow: "extended",
  completedSetWindow: "extended",
} as const;

/** The operation's local day decides which shortfalls are still ahead. */
export const BUSINESS_TIME_ZONE = "America/Edmonton";

type NotificationRowForEmail = {
  id: string;
  recipient_employee_id: string;
  type: string;
  title: string;
  body: string;
  href: string | null;
};

function toEmailCandidates(rows: NotificationRowForEmail[]): NotificationEmailCandidate[] {
  return rows.map((row) => ({
    id: row.id,
    employeeId: row.recipient_employee_id,
    type: row.type as NotificationEmailCandidate["type"],
    title: row.title,
    body: row.body,
    href: row.href,
  }));
}

/**
 * Sends the outbox before the action returns.
 *
 * This used to be deferred with `after`, which kept the write fast but meant
 * nothing was ever sent by the request that created it: in production the
 * callback did not survive the response closing, and notifications only went
 * out when some later action's flush swept up the backlog — twenty minutes
 * late, or not until somebody else posted overtime. Overtime that arrives
 * after it has been claimed is worth less than the latency it saved.
 *
 * One batched Resend call, and it never rejects, so it cannot fail the
 * mutation that caused it.
 */
async function flushEmailsBeforeReturning(supabase: SupabaseAdminClient) {
  await flushNotificationEmails(supabase).catch((error: unknown) => {
    console.error("Notification email failed:", error);
  });
}

/** Resend's daily allowance on this plan, shared with account invites. */
const DAILY_NOTIFICATION_EMAIL_LIMIT = 100;

/** No single save may spend the whole day's allowance. */
const PER_RUN_NOTIFICATION_EMAIL_LIMIT = 40;

/** Nobody wants to hear about a shift that opened last month. */
const NOTIFICATION_EMAIL_BACKLOG_DAYS = 7;

/**
 * Sends the notifications that are still owed an email.
 *
 * `emailed_at` makes the notifications table its own outbox: a row that is
 * still open, still unread and still unsent is work to do. A burst larger than
 * the daily allowance therefore sends what it can and leaves the rest for the
 * next save, rather than losing the overflow to a rejected request — which is
 * what happened when each write tried to send its own notifications there and
 * then.
 *
 * The column records that a notification's email was *decided*, not that it
 * was delivered. Rows skipped for an opt-out or a missing address are stamped
 * too, or every later run would pick them up again forever.
 */
async function flushNotificationEmails(supabase: SupabaseAdminClient) {
  const startOfDay = new Date();
  startOfDay.setUTCHours(0, 0, 0, 0);

  const { count, error: countError } = await supabase
    .from("notifications")
    .select("id", { count: "exact", head: true })
    .gte("emailed_at", startOfDay.toISOString());

  if (countError) {
    console.error("Notification email budget could not be read, so nothing was sent:", countError.message);
    return;
  }

  const budget = Math.min(
    DAILY_NOTIFICATION_EMAIL_LIMIT - (count ?? 0),
    PER_RUN_NOTIFICATION_EMAIL_LIMIT,
  );

  if (budget <= 0) {
    console.warn(
      `Notification email paused: ${count ?? 0} already sent today against a limit of ${DAILY_NOTIFICATION_EMAIL_LIMIT}.`,
    );
    return;
  }

  const backlogCutoff = new Date(Date.now() - NOTIFICATION_EMAIL_BACKLOG_DAYS * 24 * 60 * 60 * 1000);
  const { data, error } = await supabase
    .from("notifications")
    .select("id, recipient_employee_id, type, title, body, href, company_id, site_id, business_area_id")
    .is("emailed_at", null)
    .is("dismissed_at", null)
    .is("resolved_at", null)
    .is("read_at", null)
    .in("type", EMAILED_NOTIFICATION_TYPES.map((entry) => entry.value))
    .gte("created_at", backlogCutoff.toISOString())
    .order("created_at")
    .limit(200);

  if (error) {
    console.error("Notifications awaiting email could not be read:", error.message);
    return;
  }

  const pending = (data as Array<NotificationRowForEmail & ScopedDatabaseRow> | null) ?? [];

  if (pending.length === 0) {
    return;
  }

  const subscriptions = await readNotificationEmailSubscriptions(
    pending.map((row) => row.recipient_employee_id),
  );

  if (!subscriptions.ok) {
    return;
  }

  const contacts = new Map<string, EmployeeContact>();
  const byScope = pending.reduce((map, row) => {
    const key = `${row.company_id}:${row.site_id}:${row.business_area_id}`;
    const entry = map.get(key) ?? {
      scope: { companyId: row.company_id, siteId: row.site_id, businessAreaId: row.business_area_id },
      employeeIds: [] as string[],
    };
    entry.employeeIds.push(row.recipient_employee_id);
    map.set(key, entry);
    return map;
  }, new Map<string, { scope: ActionScope; employeeIds: string[] }>());

  for (const entry of byScope.values()) {
    for (const [employeeId, contact] of await getEmployeeContactsByIds(entry.employeeIds, entry.scope)) {
      contacts.set(employeeId, contact);
    }
  }

  const selection = selectEmailRecipients({
    notifications: toEmailCandidates(pending),
    contactsByEmployeeId: contacts,
    subscribedKeys: subscriptions.subscribed,
  });
  const sending = selection.recipients.slice(0, budget);
  const deferred = selection.recipients.slice(budget);

  if (sending.length > 0) {
    await sendNotificationEmails({ recipients: sending });
  }

  // Everything considered this round is stamped, apart from what the budget
  // pushed to the next run.
  const deferredIds = new Set(deferred.flatMap((recipient) => recipient.notificationIds));
  const handledIds = pending.map((row) => row.id).filter((id) => !deferredIds.has(id));

  for (let from = 0; from < handledIds.length; from += 200) {
    const { error: stampError } = await supabase
      .from("notifications")
      .update({ emailed_at: new Date().toISOString() })
      .in("id", handledIds.slice(from, from + 200));

    if (stampError) {
      console.error("Notification email state could not be recorded:", stampError.message);
      break;
    }
  }

  console.info(
    `Notification email: ${sending.length} sent, ${deferred.length} held for the next run, ` +
      `${selection.skipped.noEmail} without an address, ${selection.skipped.unsubscribed} not subscribed, ` +
      `${selection.skipped.collapsed} folded into another email.`,
  );
}

export async function createOvertimeRemovedNotifications(
  supabase: SupabaseAdminClient,
  notifications: RemovedOvertimeClaimNotification[],
) {
  if (notifications.length === 0) {
    return { ok: true as const };
  }

  const rows = notifications.map((notification) => ({
    id: buildOvertimeRemovedNotificationId(notification.claimId),
    recipient_employee_id: notification.employeeId,
    type: "overtime_removed",
    title: "Overtime no longer needed",
    body: `${notification.scheduleName} ${notification.assignmentLabel} overtime on ${notification.date} is no longer needed because the posting was filled or changed.`,
    href: `/overtime?month=${notification.date.slice(0, 7)}`,
    ...toDatabaseScope(notification.scope),
  }));

  // Keyed on the claim, so a sweep that re-detects the same release after an
  // earlier attempt returned early collides instead of writing a second row.
  const { data, error } = await supabase
    .from("notifications")
    .upsert(rows, { onConflict: "id", ignoreDuplicates: true })
    .select("id");

  if (error) {
    return {
      ok: false as const,
      message: `Could not create overtime notification: ${error.message}`,
      inserted: [] as typeof rows,
    };
  }

  const insertedIds = new Set(((data as Array<{ id: string }> | null) ?? []).map((row) => row.id));
  const inserted = rows.filter((row) => insertedIds.has(row.id));

  if (inserted.length > MAX_OVERTIME_REMOVED_EMAILS_PER_SWEEP) {
    console.warn(
      `${inserted.length} overtime releases in one sweep exceeded the email cap of ` +
        `${MAX_OVERTIME_REMOVED_EMAILS_PER_SWEEP}; the notifications were written but not emailed.`,
    );
    return { ok: true as const, inserted };
  }

  const contactsByScope = await Promise.all(
    Array.from(
      notifications.reduce((map, notification) => {
        const key = `${notification.scope.companyId}:${notification.scope.siteId}:${notification.scope.businessAreaId}`;
        const entry = map.get(key) ?? { scope: notification.scope, employeeIds: [] as string[] };
        entry.employeeIds.push(notification.employeeId);
        map.set(key, entry);
        return map;
      }, new Map<string, { scope: ActionScope; employeeIds: string[] }>()).values(),
    ).map((entry) => getEmployeeContactsByIds(entry.employeeIds, entry.scope)),
  );

  await flushEmailsBeforeReturning(supabase);

  return { ok: true as const, inserted };
}

/**
 * Tells everyone who could actually work a newly posted shift about it.
 *
 * Recipients are recomputed here from the snapshot, never taken from the
 * request: the browser's idea of who is eligible is a rendering detail, and the
 * only list that matters is the one the claim flow itself would accept.
 *
 * Called after the posting row is committed and never allowed to fail the
 * action. A posting that exists with nobody told is a smaller problem than a
 * posting that silently failed to be created, and the ids are stable, so a
 * retry writes the same rows rather than a second set.
 */
export async function createOvertimePostingNotifications(
  supabase: SupabaseAdminClient,
  input: {
    postingId: string;
    competencyId: string | null;
    dates: string[];
    month: string;
    assignmentLabel: string;
    scheduleName: string;
    scope: ActionScope;
    snapshot: SchedulerSnapshot;
  },
) {
  const target = { competencyId: input.competencyId, dates: input.dates };
  const conflicts = buildOvertimeConflicts(input.snapshot);
  const recipients = input.snapshot.schedules
    .flatMap((schedule) => schedule.employees)
    .filter((employee) => canBeNotifiedAboutPosting(employee, target, input.snapshot, conflicts));

  if (recipients.length === 0) {
    return { ok: true as const, notified: 0 };
  }

  const rows = recipients.map((employee) => ({
    ...buildOvertimePostingNotification({
      postingId: input.postingId,
      employeeId: employee.id,
      assignmentLabel: input.assignmentLabel,
      scheduleName: input.scheduleName,
      dates: input.dates,
      month: input.month,
    }),
    ...toDatabaseScope(input.scope),
  }));

  // The id is derived from the posting and the recipient, so a replayed
  // enqueue collides with what it already wrote instead of duplicating it.
  // `ignoreDuplicates` compiles to ON CONFLICT DO NOTHING, so what comes back
  // is only what was actually inserted — which is what email is gated on.
  const { data, error } = await supabase
    .from("notifications")
    .upsert(rows, { onConflict: "id", ignoreDuplicates: true })
    .select("id");

  if (error) {
    console.error(
      `Overtime posting ${input.postingId} was created but its notifications could not be written:`,
      error.message,
    );
    return { ok: false as const, notified: 0, inserted: [] as typeof rows };
  }

  const insertedIds = new Set(((data as Array<{ id: string }> | null) ?? []).map((row) => row.id));
  const inserted = rows.filter((row) => insertedIds.has(row.id));

  await flushEmailsBeforeReturning(supabase);

  return { ok: true as const, notified: rows.length, inserted };
}

/**
 * Keeps the bell in step with the overtime the board is generating.
 *
 * Generated postings are gaps a completed set leaves; they have no posting row
 * to notify from, and they open and close as a schedule is edited. So this
 * reconciles rather than appends: it works out what overtime each worker could
 * claim right now and makes their notices say that, announcing a set that has
 * become short, correcting the count as it moves, and retiring the notice once
 * nothing in that set is open to them. A notice for overtime somebody else has
 * already taken is worse than no notice at all.
 *
 * Retired notices are hidden, not deleted. The row's id is what records that
 * the announcement was made, so keeping it means a set that goes short again
 * shows up again without sending a second email.
 */
async function reconcileOvertimeShortfallNotices(
  supabase: SupabaseAdminClient,
  months: string[],
  session: AppSession | null,
  /**
   * Snapshots the caller has already loaded, keyed by month.
   *
   * Filled by the sweep as it runs and read here afterwards, since this job is
   * deferred until the response has gone out. Handing the object over rather
   * than relying on React's `cache()` is deliberate: that cache only memoises
   * inside a render scope, so two calls in a server action load twice.
   */
  loadedSnapshots: Map<string, SchedulerSnapshot> = new Map(),
) {
  const sessionScope = getSessionScope(session);

  if (!sessionScope) {
    return;
  }

  const today = getCurrentDateKey(BUSINESS_TIME_ZONE);
  let changedAny = false;

  for (const month of Array.from(new Set(months.filter(Boolean)))) {
    if (month < today.slice(0, 7)) {
      continue;
    }

    const snapshot =
      loadedSnapshots.get(month) ??
      (await getScheduleReferenceSnapshot(month, session, SHARED_SNAPSHOT_OPTIONS));

    // Generated overtime only exists inside a completed set, so a month with
    // none has nothing to announce and nothing to retire. Most edited months
    // are still being built and qualify, which skips the whole derivation.
    const monthEnd = `${month}-31`;
    const hasCompletedSet = snapshot.completedSets.some(
      (completedSet) => completedSet.startDate <= monthEnd && completedSet.endDate >= `${month}-01`,
    );

    if (!hasCompletedSet) {
      continue;
    }

    const employees = snapshot.schedules.flatMap((schedule) => schedule.employees);
    const conflicts = buildOvertimeConflicts(snapshot);
    const notices = groupShortfallNotices(
      findOvertimeShortfalls(snapshot, today).flatMap((shortfall) =>
        employees
          .filter((employee) =>
            canBeNotifiedAboutPosting(
              employee,
              { competencyId: shortfall.competencyId, dates: shortfall.dates },
              snapshot,
              conflicts,
            ),
          )
          .map((employee) => ({ employeeId: employee.id, shortfall })),
      ),
    );

    const existing = await readShortfallNoticeRows(supabase, month);

    if (!existing) {
      continue;
    }

    const wanted = notices.map((notice) => {
      const schedule = snapshot.schedules.find((entry) => entry.id === notice.scheduleId);

      return {
        ...buildShortfallNotification({
          noticeKey: notice.key,
          employeeId: notice.employeeId,
          scheduleName: `Shift ${notice.scheduleName}`,
          dates: notice.dates,
          slotCount: notice.slotCount,
          month,
        }),
        resolved_at: null,
        ...toDatabaseScope({
          companyId: schedule?.companyId ?? sessionScope.companyId,
          siteId: schedule?.siteId ?? sessionScope.siteId,
          businessAreaId: schedule?.businessAreaId ?? sessionScope.businessAreaId,
        }),
      };
    });

    const wantedIds = new Set(wanted.map((row) => row.id));
    const changed = wanted.filter((row) => {
      const current = existing.get(row.id);
      return !current || current.body !== row.body || current.resolvedAt !== null;
    });
    const staleIds = Array.from(existing.entries())
      .filter(([id, row]) => !wantedIds.has(id) && row.resolvedAt === null)
      .map(([id]) => id);

    if (changed.length > 0) {
      const { error } = await supabase.from("notifications").upsert(changed, { onConflict: "id" });

      if (error) {
        console.error(`Generated overtime notices for ${month} could not be written:`, error.message);
        continue;
      }

      changedAny = true;
    }

    for (let from = 0; from < staleIds.length; from += 200) {
      const { error } = await supabase
        .from("notifications")
        .update({ resolved_at: new Date().toISOString() })
        .in("id", staleIds.slice(from, from + 200));

      if (error) {
        console.error(`Filled overtime notices for ${month} could not be retired:`, error.message);
        break;
      }

      changedAny = true;
    }
  }

  if (changedAny) {
    revalidatePath("/notifications");
    // This whole job is already deferred, so sending here costs the save
    // nothing and stops generated overtime waiting on an unrelated action's
    // flush to reach anyone.
    await flushEmailsBeforeReturning(supabase);
  }
}

/**
 * Every generated-overtime notice already written for the month.
 *
 * Returns null when the read fails, so the caller leaves the month alone rather
 * than treating "could not check" as "nothing sent" and announcing it all over.
 */
async function readShortfallNoticeRows(supabase: SupabaseAdminClient, month: string) {
  const rows = new Map<string, { body: string; resolvedAt: string | null }>();

  // Paged: a response stops at 1,000 rows, and a truncated list would re-announce
  // the overflow on every autosave.
  for (let from = 0; ; from += 1000) {
    const { data, error } = await supabase
      .from("notifications")
      .select("id, body, resolved_at")
      .eq("type", NOTIFICATION_TYPES.overtimePosted)
      .like("id", `${buildShortfallNotificationIdPrefix(month)}%`)
      .order("id")
      .range(from, from + 999);

    if (error) {
      console.error(`Generated overtime for ${month} could not be checked for earlier notices:`, error.message);
      return null;
    }

    const page = (data as Array<{ id: string; body: string; resolved_at: string | null }> | null) ?? [];

    for (const row of page) {
      rows.set(row.id, { body: row.body, resolvedAt: row.resolved_at });
    }

    if (page.length < 1000) {
      return rows;
    }
  }
}


/**
 * Retires the "overtime available" notices for a posting that no longer exists.
 *
 * Only the claimants are told the overtime went away; everyone else who was
 * offered it would otherwise keep a notice pointing at a posting that is gone.
 */
export async function resolveManualPostingNotices(supabase: SupabaseAdminClient, postingId: string) {
  const { error } = await supabase
    .from("notifications")
    .update({ resolved_at: new Date().toISOString() })
    .eq("type", NOTIFICATION_TYPES.overtimePosted)
    .like("id", `${buildOvertimePostingNotificationId(postingId, "")}%`)
    .is("resolved_at", null);

  if (error) {
    console.error(`Notices for overtime posting ${postingId} could not be retired:`, error.message);
  }
}

/**
 * Tells each crew's leaders that a swap is waiting on them.
 *
 * Both sides are told as soon as the swap is agreed, rather than the second
 * waiting on the first: approval order does not matter, and a leader who is
 * beaten to it has their notice retired rather than left pointing at work
 * somebody else has done.
 *
 * Leaders only. Admins can approve either side, but telling every admin about
 * every swap would bury the ones that are genuinely theirs.
 */
export async function createMutualApprovalNotifications(
  supabase: SupabaseAdminClient,
  input: {
    postingId: string;
    ownerName: string;
    applicantName: string;
    dates: string[];
    month: string;
    scope: ActionScope;
    sides: Array<{ side: "owner" | "applicant"; scheduleId: string; scheduleName: string }>;
  },
) {
  const leadersBySchedule = await getLeaderEmployeeIdsForSchedules(
    input.sides.map((side) => side.scheduleId),
    input.scope,
  );
  const rows = input.sides.flatMap((side) =>
    (leadersBySchedule.get(side.scheduleId) ?? []).map((employeeId) => ({
      ...buildMutualApprovalNotification({
        postingId: input.postingId,
        side: side.side,
        employeeId,
        scheduleName: side.scheduleName,
        ownerName: input.ownerName,
        applicantName: input.applicantName,
        dates: input.dates,
        month: input.month,
      }),
      ...toDatabaseScope(input.scope),
    })),
  );

  if (rows.length === 0) {
    console.warn(`Mutual ${input.postingId} is awaiting approval but neither crew has a leader to tell.`);
    return;
  }

  const { error } = await supabase
    .from("notifications")
    .upsert(rows, { onConflict: "id", ignoreDuplicates: true });

  if (error) {
    console.error(`Mutual ${input.postingId} approval notices could not be written:`, error.message);
    return;
  }

  revalidatePath("/notifications");
  await flushEmailsBeforeReturning(supabase);
}

/**
 * Retires approval notices once there is nothing left to approve.
 *
 * With no side given it clears both, for a swap that was rejected, withdrawn
 * or cancelled outright.
 */
export async function resolveMutualApprovalNotices(
  supabase: SupabaseAdminClient,
  postingId: string,
  side?: "owner" | "applicant",
) {
  const { error } = await supabase
    .from("notifications")
    .update({ resolved_at: new Date().toISOString() })
    .eq("type", NOTIFICATION_TYPES.mutualApproval)
    .like("id", `${buildMutualApprovalNotificationPrefix(postingId, side)}%`)
    .is("resolved_at", null);

  if (error) {
    console.error(`Mutual ${postingId} approval notices could not be retired:`, error.message);
    return;
  }

  revalidatePath("/notifications");
}

/** Runs the shortfall notices once the save's response has gone out. */
export function scheduleShortfallNotifications(
  supabase: SupabaseAdminClient,
  months: string[],
  session: AppSession | null,
  loadedSnapshots: Map<string, SchedulerSnapshot> = new Map(),
) {
  const run = () =>
    reconcileOvertimeShortfallNotices(supabase, months, session, loadedSnapshots).catch((error: unknown) => {
      console.error("Generated overtime notifications failed:", error);
    });

  try {
    after(run);
  } catch (error) {
    console.error("Generated overtime notifications could not be deferred, running inline instead:", error);
    void run();
  }
}

/**
 * Recalculates OT claims after a scheduling change.
 *
 * Claims that still fit the staffing requirements are kept. Claims that no
 * longer represent a real shortage are released and their derived schedule rows
 * are removed/restored.
 */
export async function removeStaleOvertimeClaims(
  supabase: SupabaseAdminClient,
  months: string[],
  session: AppSession | null,
  forcedRanges: Array<{ scheduleId: string; startDate: string; endDate: string }> = [],
) {
  const uniqueMonths = Array.from(new Set(months.filter(Boolean)));
  let removedClaims = 0;
  let removedManualPostings = 0;

  // Every save that can open a gap passes through here. Deferred, so it reads
  // the schedule as this sweep leaves it and never slows the save. The map is
  // empty now and filled by the loop below; the deferred job runs after the
  // response, by which time it holds every snapshot this sweep loaded.
  const loadedSnapshots = new Map<string, SchedulerSnapshot>();

  scheduleShortfallNotifications(supabase, uniqueMonths, session, loadedSnapshots);

  for (const month of uniqueMonths) {
    const snapshot = await getScheduleReferenceSnapshot(month, session, SHARED_SNAPSHOT_OPTIONS);
    loadedSnapshots.set(month, snapshot);
    if (!snapshot.overtimeClaims.length && !snapshot.manualOvertimePostings.length) continue;

    const monthDays = getMonthDays(month);
    const completedDateKeys = snapshot.completedSets.reduce<Set<string>>((set, completedSet) => {
      for (const day of monthDays) {
        if (day.date >= completedSet.startDate && day.date <= completedSet.endDate) {
          set.add(`${completedSet.scheduleId}:${day.date}`);
        }
      }

      return set;
    }, new Set<string>());
    // A swap claim names one post but answers a shortage on another, so the
    // claim is measured against the post it covers. Keyed on the claimed post
    // it looked permanently needed: the covered post could be filled by someone
    // regular while the claimed post still read as empty.
    const coverageIndex = buildOvertimeCoverageIndex(snapshot.assignments);
    const countRegular = buildOvertimeAssignmentCounts(
      snapshot.assignments.filter(row => !isOvertimeGeneratedAssignment(row.notes)),
    );
    const countMutual = buildOvertimeAssignmentCounts(
      snapshot.assignments.filter(row => isMutualGeneratedAssignment(row.notes)),
    );
    const claimsByCoverageKey = snapshot.overtimeClaims.reduce<Record<string, typeof snapshot.overtimeClaims>>(
      (map, claim) => {
        const coveredCompetencyId = resolveClaimCoverageCompetencyId(claim, coverageIndex);
        const key = `${claim.scheduleId}:${coveredCompetencyId}:${claim.date}`;
        map[key] ??= [];
        map[key].push(claim);
        return map;
      },
      {},
    );
    const staleClaimsToRemove = snapshot.schedules.flatMap((schedule) =>
      monthDays.flatMap((day) => {
        if (shiftForDate(schedule, day.date) === "OFF") {
          return [];
        }

        return snapshot.competencies.flatMap((competency) => {
          const claims =
            claimsByCoverageKey[`${schedule.id}:${competency.id}:${day.date}`]
              ?.slice()
              .sort((left, right) => left.id.localeCompare(right.id)) ?? [];

          if (claims.length === 0) {
            return [];
          }

          const isForceEvaluated = forcedRanges.some(
            (range) =>
              range.scheduleId === schedule.id &&
              day.date >= range.startDate &&
              day.date <= range.endDate,
          );

          if (!isForceEvaluated && !completedDateKeys.has(`${schedule.id}:${day.date}`)) {
            return [];
          }

          const regularFilled = countRegular({ scheduleId: schedule.id, competencyId: competency.id }, day.date);
          const allowedClaims = Math.max(0, competency.requiredStaff - regularFilled);

          return claims.slice(allowedClaims);
        });
      }),
    );
    const manualPostingsToDelete = snapshot.manualOvertimePostings.filter((posting) => {
      if (!posting.scheduleId || posting.dates.length === 0) {
        return false;
      }

      return posting.dates.every((date) => {
        const isForceEvaluated = forcedRanges.some(
          (range) =>
            range.scheduleId === posting.scheduleId &&
            date >= range.startDate &&
            date <= range.endDate,
        );

        if (!isForceEvaluated && !completedDateKeys.has(`${posting.scheduleId}:${date}`)) {
          return false;
        }

        const mutualFilledSlots = countMutual(posting, date);

        return mutualFilledSlots >= posting.slotCount;
      });
    });
    const manualPostingIdsToDelete = new Set(manualPostingsToDelete.map((posting) => posting.id));
    const manualPostingClaimsToRemove = snapshot.overtimeClaims.filter(
      (claim) => claim.manualPostingId && manualPostingIdsToDelete.has(claim.manualPostingId),
    );
    const claimsToRemove = Array.from(
      new Map([...staleClaimsToRemove, ...manualPostingClaimsToRemove].map((claim) => [claim.id, claim])).values(),
    );

    if (claimsToRemove.length === 0 && manualPostingsToDelete.length === 0) {
      continue;
    }

    const mainScheduleClaimsToRemove = claimsToRemove.filter(
      (claim): claim is (typeof claimsToRemove)[number] & { scheduleId: string } => Boolean(claim.scheduleId),
    );
    const restorableMainScheduleClaims = mainScheduleClaimsToRemove.filter(
      (claim): claim is (typeof mainScheduleClaimsToRemove)[number] & { competencyId: string } =>
        Boolean(claim.competencyId),
    );

    if (claimsToRemove.length > 0) {
      const notificationRows = claimsToRemove.map<RemovedOvertimeClaimNotification>((claim) => {
        const schedule = claim.scheduleId
          ? snapshot.schedules.find((entry) => entry.id === claim.scheduleId)
          : null;
        const competency = claim.competencyId
          ? snapshot.competencies.find((entry) => entry.id === claim.competencyId)
          : null;
        const timeCode = claim.timeCodeId
          ? snapshot.timeCodes.find((entry) => entry.id === claim.timeCodeId)
          : null;

        return {
          claimId: claim.id,
          employeeId: claim.employeeId,
          scheduleName: schedule?.name ? `Shift ${schedule.name}` : "Your",
          assignmentLabel: competency?.code ?? timeCode?.code ?? "posting",
          date: claim.date,
          scope: {
            companyId: claim.companyId ?? "",
            siteId: claim.siteId ?? "",
            businessAreaId: claim.businessAreaId ?? "",
          },
        };
      }).filter((notification) => notification.scope.companyId && notification.scope.siteId && notification.scope.businessAreaId);

      const restoreResult = await restoreSwappedAssignmentsForClaims(
        supabase,
        restorableMainScheduleClaims.map((claim) => ({
          scheduleId: claim.scheduleId,
          employeeId: claim.employeeId,
          competencyId: claim.competencyId,
          date: claim.date,
        })),
      );

      if (!restoreResult.ok) {
        return {
          ok: false as const,
          message: restoreResult.message,
          removedClaims,
          removedManualPostings,
        };
      }

      const claimIds = claimsToRemove.map((claim) => claim.id);
      const { error: claimDeleteError } = await supabase.from("overtime_claims").delete().in("id", claimIds);

      if (claimDeleteError) {
        return {
          ok: false as const,
          message: `Assignments saved, but overtime cleanup failed: ${claimDeleteError.message}`,
          removedClaims,
          removedManualPostings,
        };
      }

      // Only once the claims are actually gone. This sweep runs on every
      // autosave, so notifying before the delete meant a failure here replayed
      // the same notifications every few seconds.
      const notificationResult = await createOvertimeRemovedNotifications(supabase, notificationRows);

      if (!notificationResult.ok) {
        console.error(notificationResult.message);
      }

      const clearAssignmentsResult = await clearClaimantAssignmentsForClaims(
        supabase,
        mainScheduleClaimsToRemove
          .filter((claim): claim is (typeof mainScheduleClaimsToRemove)[number] & { competencyId: string } =>
            Boolean(claim.competencyId ?? claim.timeCodeId),
          )
          .map((claim) => ({
            scheduleId: claim.scheduleId,
            employeeId: claim.employeeId,
            competencyId: claim.competencyId ?? claim.timeCodeId ?? "",
            date: claim.date,
          })),
      );

      if (!clearAssignmentsResult.ok) {
        return {
          ok: false as const,
          message: `Assignments saved, but overtime cleanup failed: ${clearAssignmentsResult.message}`,
          removedClaims,
          removedManualPostings,
        };
      }

      removedClaims += claimsToRemove.length;
      revalidatePath("/notifications");
    }

    if (manualPostingsToDelete.length > 0) {
      const { error: postingDeleteError } = await supabase
        .from("manual_overtime_postings")
        .delete()
        .in("id", Array.from(manualPostingIdsToDelete));

      if (postingDeleteError) {
        return {
          ok: false as const,
          message: `Assignments saved, but overtime posting cleanup failed: ${postingDeleteError.message}`,
          removedClaims,
          removedManualPostings,
        };
      }

      removedManualPostings += manualPostingsToDelete.length;
    }
  }

  return {
    ok: true as const,
    removedClaims,
    removedManualPostings,
  };
}
