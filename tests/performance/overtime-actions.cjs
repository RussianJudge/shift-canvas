// Real server actions and Supabase query builders, isolated transport. No credentials or network.
const assert = require("node:assert/strict");
const { fixtureSession, makeFixtures, fixtureRead } = require("../performance-fixture.ts");

let session = fixtureSession("leader");
const invalidated = new Set();
const writes = [];
const tables = makeFixtures(0);
const date = "2099-01-07";
const scope = { company_id: "company", site_id: "site", business_area_id: "area" };
const input = { scheduleId: "team1", employeeId: "emp0", competencyId: "comp0", dates: [date] };
const assigned = {
  ...scope, employee_id: input.employeeId, schedule_id: input.scheduleId, assignment_date: date,
  competency_id: input.competencyId, time_code_id: null, shift_kind: "DAY", notes: null,
};
tables.schedules[0].start_date = "2099-01-01";
tables.schedules[1].start_date = date;
tables.completed_sets = [{ ...scope, schedule_id: "team1", month_key: "2099-01", start_date: date, end_date: "2099-01-12" }];
tables.time_codes = [{ ...scope, id: "work", code: "W", usage_mode: "manual" }];
tables.manual_overtime_postings = [{
  ...scope, id: "m", schedule_id: "team1", month_key: "2099-01", posting_dates: [date],
  competency_id: "comp0", time_code_id: null, slot_count: 2, shift_kind: "DAY",
}];

function stub(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub("next/cache", { revalidatePath: path => invalidated.add(path) });
stub("next/server", { after: () => {} });
stub("../../lib/auth.ts", { getAppSession: async () => session });
stub("../../lib/email.tsx", {});

globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  assert.equal(url.origin, "https://fixture.invalid");
  const table = url.pathname.split("/").at(-1);
  if (init.method === "HEAD") return new Response(null, { headers: { "content-range": "*/0" } });
  if (init.method !== "GET") {
    const body = init.body ? JSON.parse(init.body) : [];
    writes.push({ table, method: init.method, body, params: url.searchParams });
    return Response.json(body);
  }
  if (table === "notifications" || url.searchParams.has("notes")) return Response.json([]);
  const { page } = fixtureRead(tables, url);
  // Apply the SELECT projection: missing organizational keys must not be
  // silently supplied by the fixture when testing cancellation notices.
  const columns = url.searchParams.get("select").split(",");
  return Response.json(page.map(row => Object.fromEntries(columns.map(key => [key, row[key]]))),
    { headers: { "content-range": page.length ? "0-" + (page.length - 1) + "/" + page.length : "*/0" } });
};

const { claimOvertimePosting: claim, releaseOvertimePosting: release, deleteManualOvertimePosting: remove,
  setScheduleSetCompletion: complete, loadMyOvertimeClaims: list } = require("../../app/actions.ts");
function reset() {
  invalidated.clear();
  writes.length = 0;
}
function expectRefresh() {
  assert.ok(invalidated.has("/overtime"));
  assert.ok(invalidated.has("/schedule"));
}
function notifications() {
  return writes.filter(w => w.table === "notifications" && w.method === "POST").flatMap(w => w.body);
}
async function run() {
  const confirmed = { ...input, confirmedNightShiftTurnaround: true };
  const manual = { ...confirmed, manualPostingId: "m" };
  session = null;
  assert.equal((await list("emp0")).ok, false);
  session = fixtureSession();
  assert.equal((await list("emp20")).ok, false);
  assert.equal((await claim({ ...input, employeeId: "emp20" })).ok, false);
  assert.equal((await release({ ...input, employeeId: "emp20" })).ok, false);
  assert.equal((await remove({ postingId: "m" })).ok, false);
  assert.match((await claim(input)).message, /modified schedule/);
  tables.schedule_assignments = [{ ...assigned, notes: "MUT|posting:another", competency_id: null }];
  assert.match((await claim(confirmed)).message, /mutual/);
  tables.schedule_assignments = [];
  tables.sub_schedule_assignments = [{ ...assigned, sub_schedule_id: "sub1" }];
  assert.match((await claim(confirmed)).message, /not available/);
  tables.sub_schedule_assignments = [];
  assert.equal(writes.length, 0);

  assert.equal((await claim(confirmed)).ok, true);
  expectRefresh();
  reset();
  assert.equal((await release(input)).ok, true);
  expectRefresh();
  reset();
  tables.employee_competencies.push({ ...scope, employee_id: "emp41", competency_id: "comp0" });
  tables.schedule_assignments = [{ ...assigned, employee_id: "emp41", competency_id: "comp0" }];
  const swap = { ...confirmed, coverageCompetencyId: "comp1", swapEmployeeId: "emp41" };
  assert.equal((await claim(swap)).ok, true);
  const shifts = writes.find(w => w.table === "schedule_assignments").body;
  assert.equal(shifts[1].competency_id, "comp1");
  assert.match(shifts[0].notes, /coverage:comp1/);
  tables.schedule_assignments = [];
  assert.equal((await claim(swap)).ok, false, "a stale swap candidate must not be used");

  session = fixtureSession("leader");
  reset();
  const results = await Promise.all([claim(manual), claim({ ...manual, employeeId: "emp20" })]);
  assert.ok(results.every(result => result.ok));
  const claims = writes.filter(w => w.table === "overtime_claims").flatMap(w => w.body);
  assert.deepEqual(claims.map(c => c.employee_id).sort(), ["emp0", "emp20"]);
  tables.overtime_claims = claims;
  assert.match((await claim({ ...manual, employeeId: "emp40" })).message, /fully claimed/);
  assert.equal((await list("emp20")).claims.length, 1);

  reset();
  assert.equal((await remove({ postingId: "m" })).ok, true);
  expectRefresh();
  assert.deepEqual(notifications().map(n => n.recipient_employee_id).sort(), ["emp0", "emp20"]);

  // A mutual fills one manual slot. With two required, one of the two
  // existing claims is now stale, not both. Keep the other claimant.
  reset();
  tables.schedule_assignments = [
    { ...assigned, employee_id: "emp50", notes: "MUT|posting:filled" },
    { ...assigned, notes: "OT|claimant:emp0|claim:comp0|coverage:comp0" },
  ];
  const set = { scheduleId: "team1", startDate: date, endDate: "2099-01-12", isComplete: true };
  assert.match((await complete(set)).message, /Removed 1 overtime claim/);
  assert.deepEqual(notifications().map(n => n.recipient_employee_id), ["emp20"]);
  assert.equal(notifications()[0].company_id, "company");
  assert.ok(!writes.some(w => w.table === "manual_overtime_postings"));
  expectRefresh();

  reset();
  tables.schedule_assignments.push({ ...assigned, employee_id: "emp51", notes: "MUT|posting:second" });
  assert.match((await complete(set)).message, /Removed 2 overtime claims/);
  assert.equal(notifications().length, 2);
  assert.ok(writes.some(w => w.table === "manual_overtime_postings" && w.method === "DELETE"));

  reset();
  tables.overtime_claims = [];
  tables.schedule_assignments = [];
  tables.manual_overtime_postings[0] = {
    ...tables.manual_overtime_postings[0], schedule_id: null, sub_schedule_id: "sub1",
    competency_id: null, time_code_id: "work",
  };
  const sub = { ...manual, competencyId: null, timeCodeId: "work", scheduleId: null, subScheduleId: "sub1" };
  assert.equal((await claim(sub)).ok, true);
  expectRefresh();
  assert.ok(invalidated.has("/sub-schedules"));
  reset();
  assert.equal((await release(sub)).ok, true);
  expectRefresh();
  assert.ok(invalidated.has("/sub-schedules"));
  console.log("overtime actions passed");
}
run().catch(error => { console.error(error); process.exitCode = 1; });
