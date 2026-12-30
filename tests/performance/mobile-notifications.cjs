// Exercise the mobile routes and Supabase filters without touching a real inbox.
const assert = require("node:assert/strict");
const { createMobileSession } = require("../../lib/mobile-session.ts");
const { makeFixtures, fixtureRead } = require("../performance-fixture.ts");
const { buildMutualApprovalNotification, buildOvertimePostingNotification } = require("../../lib/notifications.ts");
const { buildTemporaryLoanAssignmentNote } = require("../../lib/temporary-loans.ts");
const cacheId = require.resolve("next/cache");
require.cache[cacheId] = { id: cacheId, filename: cacheId, loaded: true, exports: { revalidatePath() {} } };
const tables = makeFixtures(0);
const token = createMobileSession();
const scope = { company_id: "company", site_id: "site", business_area_id: "area" };
tables.mobile_sessions = [{ user_id: "worker", token_hash: token.tokenHash, expires_at: token.expiresAt }];
const overtime = buildOvertimePostingNotification({
  employeeId: "emp0", scheduleName: "3", assignmentLabel: "13", month: "2026-12",
  postingId: "manual-ot-123", dates: ["2026-12-28", "2026-12-29"],
});
const mutual = buildMutualApprovalNotification({
  postingId: "mutual-post-123", side: "owner", employeeId: "emp0", scheduleName: "3",
  ownerName: "Alex Morgan", applicantName: "Jamie Lee", month: "2026-12", dates: ["2026-12-30"],
});
const base = {
  ...scope, read_at: null, created_at: "2026-12-20T14:00:00Z", recipient_employee_id: "emp0",
  title: "Notice", type: "schedule_loan", body: "Loan cancelled", href: "/schedule?month=2026-12",
};
tables.notifications = [
  { ...base, ...overtime }, { ...base, ...mutual },
  { ...base, id: "loan", body: "You have been temporarily loaned from 3 to 2 for 1 date starting 2026-12-31." },
  { ...base, id: "old", href: "https://example.invalid/", read_at: "2026-12-21T00:00:00Z" },
  { ...base, id: "other", recipient_employee_id: "emp1" },
  { ...base, id: "outside", business_area_id: "other" },
  { ...base, id: "resolved", resolved_at: base.created_at },
  { ...base, id: "dismissed", dismissed_at: base.created_at },
];
tables.notification_email_subscriptions = [{ employee_id: "emp1", notification_type: "overtime_removed" }];
tables.manual_overtime_postings = [{
  ...scope, id: "manual-ot-123", posting_dates: ["2026-12-29", "2026-12-28"], shift_kind: "NIGHT",
  shift: { name: "3" }, post: { code: "13" },
}];
tables.schedule_assignments = [{
  ...scope, employee_id: "emp0", assignment_date: "2026-12-31", shift: { name: "2" }, post: { code: "07" },
  notes: buildTemporaryLoanAssignmentNote({ loanId: "a", role: "target", sourceScheduleId: "a",
    targetScheduleId: "b", targetCompetencyId: "c" }),
}];
tables.mutual_shift_postings = [{
  ...scope, id: "mutual-post-123", status: "pending_leader_approval", accepted_application_id: "accepted",
  dates: [{ swap_date: "2026-12-30" }], applications: [{ id: "accepted", dates: [{ swap_date: "2027-01-04" }] }],
}];

const calls = [];
let failure = "";
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  assert.equal(url.origin, "https://fixture.invalid");
  const table = url.pathname.split("/").at(-1);
  calls.push(init.method + ":" + table);
  if (table === failure) return Response.json({ message: "fixture error" }, { status: 400 });
  if (table === "mutual_shift_postings") {
    assert.equal(url.searchParams.get("applications.status"), "eq.accepted");
    url.searchParams.delete("applications.status");
  }
  const embeds = {
    mutual_shift_postings: ["applications", "dates", "applications.dates"],
    manual_overtime_postings: ["shift", "sub", "post", "time"],
    schedule_assignments: ["shift", "post"],
  };
  for (const alias of embeds[table] ?? []) {
    for (const [column, value] of Object.entries(scope)) {
      const key = alias + "." + column;
      assert.equal(url.searchParams.get(key), "eq." + value);
      url.searchParams.delete(key);
    }
  }
  if (init.method === "POST") {
    assert.equal(table, "notification_email_subscriptions");
    tables[table].push(JSON.parse(init.body));
    return new Response(null, { status: 201 });
  }
  const { page, range } = fixtureRead(tables, url);
  if (init.method === "PATCH") {
    assert.equal(table, "notifications");
    page.forEach(row => Object.assign(row, JSON.parse(init.body)));
    return new Response(null, { status: 204 });
  }
  if (init.method === "DELETE") {
    assert.equal(table, "notification_email_subscriptions");
    tables[table] = tables[table].filter(row => !page.includes(row));
    return new Response(null, { status: 204 });
  }
  const headers = { "content-range": range };
  return init.method === "HEAD" ? new Response(null, { headers }) : Response.json(page, { headers });
};

const { GET, POST } = require("../../app/api/mobile/notifications/route.ts");
const url = "https://fixture.invalid/api/mobile/notifications";
const headers = { Authorization: "Bearer " + token.token, "Content-Type": "application/json" };
async function get(view, status = 200) {
  const response = await GET(new Request(url + "?view=" + view, { headers }));
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  return response.json();
}
async function change(body, status = 200) {
  const response = await POST(new Request(url, { method: "POST", headers, body: JSON.stringify(body) }));
  assert.equal(response.status, status);
}
async function run() {
  assert.equal((await GET(new Request(url))).status, 401);
  assert.equal((await POST(new Request(url, { method: "POST" }))).status, 401);
  await get("bad", 400);
  calls.length = 0;
  assert.deepEqual(await get("count"), { unread: 3 });
  assert.deepEqual(calls.filter(call => call.includes("notifications")), ["HEAD:notifications"]);
  const { items, unread } = await get("all");
  assert.equal(unread, 3);
  assert.equal(items.length, 4);
  assert.equal(items[0].detail.shiftKind, "NIGHT");
  assert.deepEqual(items[0].detail.dates, ["2026-12-28", "2026-12-29"]);
  assert.deepEqual(items[0].destination, { tab: "Overtime", month: "2026-12" });
  assert.equal(items[1].detail.names, "Alex Morgan and Jamie Lee");
  assert.deepEqual(items[1].detail.offered, ["2027-01-04"]);
  assert.deepEqual(items[1].destination, { tab: "Mutuals", year: "2026", postingId: "mutual-post-123" });
  assert.deepEqual(items[2].destination, { tab: "Schedule", date: "2026-12-31" });
  assert.equal(items[2].detail.code, "07");
  assert.equal(items[3].destination, null);
  assert.doesNotMatch(JSON.stringify(items), /recipientEmployeeId|companyId|businessAreaId|@example|https:/);
  failure = "manual_overtime_postings";
  assert.equal((await get("all")).items[0].body, overtime.body);
  failure = "notifications";
  await get("all", 503);
  await get("count", 503);
  failure = "";
  await change({ action: "readAll", employeeId: "emp1" }, 400);
  await change({ action: "dismiss" }, 400);
  await change({ action: "dismiss", id: "other" });
  await change({ action: "read", id: "outside" });
  await change({ action: "read", id: overtime.id });
  assert.equal((await get("unread")).items.length, 2);
  await change({ action: "dismiss", id: "loan" });
  assert.equal((await get("all")).items.length, 3);
  assert.equal((await get("count")).unread, 1);
  await change({ action: "readAll" });
  assert.deepEqual((await get("unread")).items, []);
  assert.ok(tables.notifications.find(row => row.id === "loan").dismissed_at);
  assert.ok(!tables.notifications.find(row => row.id === "other").dismissed_at);
  assert.ok(tables.notifications.slice(4).every(row => row.read_at === null));
  const preference = { action: "subscribe", category: "overtime_posted", enabled: true };
  await change({ ...preference, category: "schedule_loan" }, 400);
  await change({ ...preference, employeeId: "emp1" }, 400);
  await change(preference);
  assert.deepEqual((await get("settings")).subscriptions, ["overtime_posted"]);
  await change({ ...preference, enabled: false });
  assert.deepEqual((await get("settings")).subscriptions, []);
  assert.equal(tables.notification_email_subscriptions.length, 1);
  tables.profiles[0].employee_id = null;
  await change({ action: "readAll" }, 401);
  tables.profiles[0].role = "admin";
  assert.deepEqual(await get("all"), { linked: false, unread: 0, items: [] });
  await change({ action: "readAll" }, 403);
  console.log("mobile notifications passed");
}
run().catch(error => { console.error(error); process.exitCode = 1; });
