import "server-only";
import { applySessionScope, countUnreadNotificationsForViewer, getNotificationsForViewer } from "./data";
import type { MobileInbox, MobileNotification, NotificationDestination, NotificationDetail } from "./mobile-notifications";
import { NOTIFICATION_TYPES as types } from "./notifications";
import { getSupabaseAdminClient } from "./supabase";
import { parseTemporaryLoanAssignmentNote } from "./temporary-loans";
import type { AppNotification, AppSession } from "./types";

type ManualPosting = {
  id: string;
  shift_kind: "DAY" | "NIGHT";
  posting_dates: string[];
  shift: { name: string } | null;
  sub: { name: string } | null;
  post: { code: string } | null;
  time: { code: string } | null;
};

type Approval = {
  id: string;
  accepted_application_id: string;
  dates: { swap_date: string }[];
  applications: { id: string; dates: { swap_date: string }[] }[];
};

// These are existing notification keys, not IDs supplied to the API by the phone.
function sourceId(row: AppNotification) {
  const suffix = "-" + row.recipientEmployeeId;
  const prefix = "notification-" + row.type + "-";
  if (!row.id.endsWith(suffix) || !row.id.startsWith(prefix)) return;
  const key = row.id.slice(prefix.length, -suffix.length);
  if (row.type === types.overtimePosted && /^manual-ot-[\w-]+$/.test(key)) return key;
  if (row.type === types.mutualApproval) return /^(mutual-post-[\w-]+)-(?:owner|applicant)$/.exec(key)?.[1];
}

function loanDetail(body: string): Extract<NotificationDetail, { kind: "loan" }> | undefined {
  const match = /^You have been temporarily loaned from .+ to (.+) for (\d+) dates? starting (\d{4}-\d{2}-\d{2})\.$/.exec(body);
  if (!match) return;
  const date = new Date(match[3] + "T00:00:00Z");
  if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === match[3]) {
    return { kind: "loan", date: match[3], team: match[1], count: Number(match[2]) };
  }
}

function destination(row: AppNotification, detail?: NotificationDetail, postingId?: string): NotificationDestination | null {
  // Never hand an arbitrary stored URL to the OS. Only route into these native boards.
  const match = /^\/(schedule|overtime|mutuals)\?month=(20\d{2}-(?:0[1-9]|1[0-2]))$/.exec(row.href ?? "");
  if (!match) return null;
  const [, page, month] = match;
  if (page === "schedule") return { tab: "Schedule", date: detail?.kind === "loan" ? detail.date : month + "-01" };
  if (page === "mutuals") return { tab: "Mutuals", year: month.slice(0, 4), postingId };
  return { tab: "Overtime", month };
}

// PostgREST filters on the parent don't constrain the embedded resources.
function scopedDetails<T>(query: T, session: AppSession, embeds: string[]) {
  let scoped = applySessionScope(query, session);
  for (const alias of embeds) scoped = applySessionScope(scoped, session, alias + ".");
  return scoped;
}

async function readLoanCodes(session: AppSession, dates: string[]) {
  const codes = new Map<string, string>();
  if (!dates.length || !session.employeeId) return codes;
  const db = getSupabaseAdminClient();
  if (!db) return codes;
  const query = db.from("schedule_assignments")
    .select("assignment_date, notes, shift:schedules!schedule_id(name), post:competencies!competency_id(code)")
    .eq("employee_id", session.employeeId).in("assignment_date", dates).like("notes", "LOAN|%");
  const { data } = await scopedDetails(query, session, ["shift", "post"]);
  for (const row of data ?? []) {
    if (parseTemporaryLoanAssignmentNote(row.notes).role === "target" && row.shift?.name && row.post?.code) {
      codes.set(row.assignment_date + ":" + row.shift.name, row.post.code);
    }
  }
  return codes;
}

async function readDetails(session: AppSession, ids: string[], category: "manual" | "mutual") {
  const details = new Map<string, NotificationDetail>();
  if (!ids.length) return details;
  const db = getSupabaseAdminClient();
  if (!db) return details;

  // One scoped lookup per category, not one per card. Older or retired source
  // rows may not resolve; their original notification text is still useful.
  if (category === "mutual") {
    const query = db.from("mutual_shift_postings").select(
      "id, accepted_application_id, dates:mutual_shift_posting_dates(swap_date), applications:mutual_shift_applications(id, dates:mutual_shift_application_dates(swap_date))",
    ).in("id", ids).eq("status", "pending_leader_approval").eq("applications.status", "accepted");
    const { data } = await scopedDetails(query, session, ["applications", "dates", "applications.dates"]);
    for (const row of (data ?? []) as Approval[]) {
      const accepted = row.applications.find(item => item.id === row.accepted_application_id);
      if (!accepted?.dates.length || !row.dates.length) continue;
      details.set(row.id, {
        kind: "mutual", names: "", dates: row.dates.map(day => day.swap_date).sort(),
        offered: accepted.dates.map(day => day.swap_date).sort(),
      });
    }
  } else {
    const query = db.from("manual_overtime_postings").select(
      "id, shift_kind, posting_dates, shift:schedules!schedule_id(name), sub:sub_schedules!sub_schedule_id(name), post:competencies!competency_id(code), time:time_codes!time_code_id(code)",
    ).in("id", ids);
    const { data } = await scopedDetails(query, session, ["shift", "sub", "post", "time"]);
    for (const row of (data ?? []) as ManualPosting[]) {
      const team = row.shift?.name ?? row.sub?.name;
      const code = row.post?.code ?? row.time?.code;
      if (team && code && row.posting_dates.length) {
        details.set(row.id, { kind: "overtime", team, code, shiftKind: row.shift_kind, dates: [...row.posting_dates].sort() });
      }
    }
  }
  return details;
}

export async function mobileInbox(session: AppSession, unreadOnly: boolean): Promise<MobileInbox> {
  if (!session.employeeId) return { linked: false, unread: 0, items: [] };
  const [rows, unread] = await Promise.all([
    getNotificationsForViewer(session, { limit: 100, unreadOnly, throwOnError: true }),
    countUnreadNotificationsForViewer(session, { throwOnError: true }),
  ]);
  const entries = rows.map(row => ({
    row, source: sourceId(row), loan: row.type === types.scheduleLoan ? loanDetail(row.body) : undefined,
  }));
  const ids = (type: string) => entries.flatMap(({ row, source }) => row.type === type && source ? [source] : []);
  const [manual, approvals, codes] = await Promise.all([
    readDetails(session, ids(types.overtimePosted), "manual"),
    readDetails(session, ids(types.mutualApproval), "mutual"),
    readLoanCodes(session, entries.flatMap(({ loan }) => loan ? [loan.date] : [])),
  ]);
  const items = entries.map<MobileNotification>(({ row, source, loan }) => {
    const { id, type, title, body, readAt, createdAt } = row;
    let detail = source ? manual.get(source) ?? approvals.get(source) : undefined;
    if (detail?.kind === "mutual") {
      const names = /^(.+) have agreed a swap on /.exec(body)?.[1];
      detail = names ? { ...detail, names } : undefined;
    }
    if (loan) detail = { ...loan, code: codes.get(loan.date + ":" + loan.team) };
    return { id, type, title, body, readAt, createdAt, detail, destination: destination(row, detail, source) };
  });
  return { linked: true, unread, items };
}
