// Exercise the actual bearer lookup, scoped loaders, and write paths without a live database.
const assert = require("node:assert/strict");
const { makeFixtures, fixtureRead } = require("../performance-fixture.ts");
const { createMobileSession } = require("../../lib/mobile-session.ts");
const token = createMobileSession();
const tables = makeFixtures(0);
const month = "2099-01";
const date = month + "-07";
const dates = [date, month + "-08"];
const scope = { company_id: "company", site_id: "site", business_area_id: "area" };
const login = { user_id: "worker", token_hash: token.tokenHash, expires_at: token.expiresAt };
tables.mobile_sessions = [login];
tables.schedules[0].start_date = month + "-01";
tables.schedules[1].start_date = date;
tables.completed_sets = [];
const manual = { ...scope, id: "manual", schedule_id: "team1", sub_schedule_id: null,
  month_key: month, posting_dates: dates, competency_id: "comp0", time_code_id: null,
  slot_count: 1, shift_kind: "DAY" };
tables.manual_overtime_postings = [manual, { ...manual, id: "foreign", company_id: "elsewhere" }];
const invalidated = new Set();
const writes = [];
let failedRead;
const cache = require.resolve("next/cache");
require.cache[cache] = { id: cache, filename: cache, loaded: true,
  exports: { revalidatePath: path => invalidated.add(path) } };

globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  assert.equal(url.origin, "https://fixture.invalid");
  const table = url.pathname.split("/").at(-1);
  if (init.method !== "GET") {
    const rows = init.body ? JSON.parse(init.body) : [];
    writes.push({ table, method: init.method, rows, query: url.searchParams });
    return Response.json(rows);
  }
  if (url.searchParams.has("notes")) return Response.json([]);
  if (table === failedRead) return Response.json({ message: "private database error" }, { status: 400 });
  const { page, range } = fixtureRead(tables, url);
  return Response.json(page, { headers: { "content-range": range } });
};

const { GET, POST } = require("../../app/api/mobile/overtime/route.ts");
const { GET: schedule } = require("../../app/api/mobile/schedule/route.ts");
const { startOfWeek } = require("../../lib/mobile-calendar.ts");
const url = "https://fixture.invalid/api/mobile/overtime";
const headers = { Authorization: "Bearer " + token.token, "Content-Type": "application/json" };
async function personalDay() {
  const response = await schedule(new Request("https://fixture.invalid/api/mobile/schedule?week=" + startOfWeek(date), { headers }));
  assert.equal(response.status, 200);
  const result = await response.json();
  return result.personal.find(day => day.date === date);
}
async function board() {
  const response = await GET(new Request(url + "?month=" + month, { headers }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const result = await response.json();
  assert.equal(result.month, month);
  assert.doesNotMatch(JSON.stringify(result), /employeeId|swapEmployeeId|team1|emp0|Fixture 0|OT\||@example/);
  return result;
}
async function change(body, status) {
  const response = await POST(new Request(url, { method: "POST", headers, body: JSON.stringify({ month, ...body }) }));
  const result = await response.json();
  assert.equal(response.status, status, JSON.stringify(result));
  return result;
}

async function run() {
  assert.equal((await GET(new Request(url))).status, 401);
  login.expires_at = "2020-01-01T00:00:00Z";
  await change({}, 401);
  login.expires_at = token.expiresAt;
  assert.equal((await GET(new Request(url + "?month=2099-13", { headers }))).status, 400);
  const initial = await board();
  assert.equal(initial.available.length, 1);
  const offer = initial.available[0];
  assert.equal(offer.needsConfirmation, true);
  assert.equal(offer.blockedReason, null);
  assert.deepEqual(offer.dates, dates);
  const claim = { action: "claim", id: offer.id };
  const confirmed = { ...claim, confirmedNightShiftTurnaround: true };
  assert.match((await change(claim, 409)).error, /modified schedule/);
  await change({ ...claim, confirmedNightShiftTurnaround: "true" }, 400);
  await change({ ...confirmed, employeeId: "emp1" }, 400);
  await change({ ...confirmed, dates: [date] }, 400);
  await change({ ...confirmed, action: "release" }, 409);
  failedRead = "sub_schedule_assignments";
  const failure = await change(confirmed, 503);
  assert.doesNotMatch(failure.error, /private database/);
  failedRead = null;
  manual.posting_dates = [date];
  await change(confirmed, 409);
  manual.posting_dates = dates;
  tables.schedule_assignments = [{ ...scope, employee_id: "emp0", schedule_id: "team1",
    assignment_date: date, shift_kind: "DAY", notes: "MUT|posting:example" }];
  assert.match((await board()).available[0].blockedReason, /mutual/);
  await change(confirmed, 409);
  tables.schedule_assignments = [];
  login.user_id = "leader";
  tables.profiles[1].employee_id = null;
  assert.equal((await board()).linked, false);
  await change(confirmed, 409);
  login.user_id = "worker";
  assert.equal(writes.length, 0);

  await change(confirmed, 200);
  assert.ok(invalidated.has("/overtime") && invalidated.has("/schedule"));
  tables.schedule_assignments = writes.find(w => w.table === "schedule_assignments").rows;
  tables.overtime_claims = writes.find(w => w.table === "overtime_claims").rows;
  assert.deepEqual(tables.overtime_claims.map(row => row.assignment_date), dates);
  assert.ok(tables.overtime_claims.every(row => row.employee_id === "emp0" && row.manual_posting_id === manual.id));
  assert.ok(tables.schedule_assignments.every(row => row.notes.startsWith("OT|claimant:emp0|")));
  const added = await personalDay();
  assert.equal(added.code, "1");
  assert.equal(added.detail, "602");
  assert.equal(added.shiftKind, "DAY");
  const claimed = await board();
  assert.equal(claimed.available.length, 0);
  assert.equal(claimed.claims.length, 1);
  assert.deepEqual(claimed.claims[0].dates, dates);
  const release = { action: "release", id: claimed.claims[0].id };
  writes.length = 0;
  await change(confirmed, 409);
  login.user_id = "admin";
  tables.profiles[2].employee_id = "emp20";
  assert.equal((await board()).claims.length, 0);
  await change(release, 409);
  login.user_id = "worker";
  assert.equal(writes.length, 0);
  await change(release, 200);
  const removed = writes.find(w => w.table === "overtime_claims");
  assert.equal(removed.method, "DELETE");
  assert.equal(removed.query.get("employee_id"), "eq.emp0");
  assert.equal(removed.query.get("assignment_date"), "in.(" + dates.join(",") + ")");
  assert.ok(writes.some(w => w.table === "schedule_assignments" && w.method === "DELETE"));
  tables.overtime_claims = [];
  tables.schedule_assignments = [];
  assert.equal((await personalDay()).code, "");
  await change(release, 409);

  // A time-code posting on a sub-schedule is independent of competency membership.
  tables.time_codes = [{ ...scope, id: "work", code: "W", label: "Work", usage_mode: "manual" }];
  tables.manual_overtime_postings = [{ ...manual, schedule_id: null, sub_schedule_id: "sub1",
    competency_id: null, time_code_id: "work", posting_dates: [dates[1]] }];
  const sub = (await board()).available[0];
  assert.equal(sub.code, "W");
  assert.equal(sub.needsConfirmation, false);
  writes.length = 0;
  await change({ action: "claim", id: sub.id }, 200);
  assert.equal(writes.find(w => w.table === "sub_schedule_assignments").rows[0].time_code_id, "work");

  // Generated shortage, with another worker able to rotate from post 1 to 2.
  tables.manual_overtime_postings = [];
  tables.completed_sets = [{ ...scope, schedule_id: "team1", month_key: month, start_date: date, end_date: month + "-12" }];
  tables.schedule_competencies = tables.schedule_competencies.filter(row => ["comp0", "comp1"].includes(row.competency_id));
  tables.competencies[0].required_staff = 1;
  tables.employee_competencies.push({ ...scope, employee_id: "emp41", competency_id: "comp0" });
  tables.schedule_assignments = [...dates, month + "-09"].map(assignment_date => ({
    ...scope, employee_id: "emp41", schedule_id: "team1", assignment_date, shift_kind: "DAY", competency_id: "comp0",
  }));
  const choices = (await board()).available.filter(item => item.shiftKind === "DAY");
  assert.equal(choices.length, 2);
  const transfer = choices.find(item => item.coverageCode === "2");
  assert.equal(transfer.code, "1");
  assert.equal(transfer.openSlots, 2);
  assert.match(choices.find(item => item.code === "2").blockedReason, /qualified/);
  tables.employee_competencies.push({ ...scope, employee_id: "emp0", competency_id: "comp1" });
  assert.ok((await board()).available.every(item => !item.coverageCode));
  await change({ ...confirmed, id: transfer.id }, 409);
  tables.employee_competencies.pop();
  writes.length = 0;
  await change({ ...confirmed, id: transfer.id }, 200);
  const assignments = writes.find(w => w.table === "schedule_assignments").rows;
  assert.equal(assignments.length, 6);
  assert.ok(assignments.some(row => row.employee_id === "emp41" && row.competency_id === "comp1"));
  console.log("mobile overtime passed");
}
run().catch(error => { console.error(error); process.exitCode = 1; });
