import assert from "node:assert/strict";
import * as data from "../../lib/data";
import { isCompletedSetCoveringDates, needsNightBeforeFirstDayShiftConfirmation } from "../../lib/scheduling";
import { measureLoader } from "../../lib/server-performance";
import { fixtureMetrics, fixtureRead, fixtureSession, makeFixtures, month, today } from "../performance-fixture";
import { loadMetricSections } from "../../lib/metrics-data";

const worker = fixtureSession();
const leader = fixtureSession("leader");
const admin = fixtureSession("admin");
let tables = makeFixtures();
let batches: string[][] = [];
let pending: { table: string; deliver: () => void }[] = [];
let failure: unknown;
const personalRows: string[] = [];
let maxMutualUrl = 0;
let failedPage: string | undefined;
let futureReads = 0;
let failClaims = false;

// Release concurrent requests together. A dependent await creates a new batch
// without relying on CPU speed, timers, or an actual database.
globalThis.fetch = async (input, init) => {
  try {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.origin, "https://fixture.invalid");
    const { table, page, range } = fixtureRead(tables, url);
    let metricResult: ReturnType<typeof fixtureMetrics> | undefined;
    if (table === "get_metrics_range_v1") {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.p_email, leader.email);
      assert.equal(body.p_active_site_id, "site");
      assert.equal(body.p_active_business_area_id, "area");
      metricResult = fixtureMetrics(tables, body.p_start, body.p_end);
    }
    if (table === "get_overtime_months_v1") {
      assert.equal(init?.method, "POST");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        p_email: worker.email, p_active_site_id: "site", p_active_business_area_id: "area", p_current_month: month,
      });
    }
    if (table === "overtime_claims" && url.searchParams.get("assignment_date")?.startsWith("gt.")) {
      futureReads++;
      assert.equal(url.searchParams.get("assignment_date"), "gt." + today);
      assert.ok(url.searchParams.get("employee_id")?.startsWith("eq.emp"));
      if (failClaims) return Response.json({ message: "fixture error" }, { status: 400 });
    }
    if (table === "get_mutual_year_v1") {
      assert.equal(init?.method, "POST");
      assert.deepEqual(JSON.parse(String(init?.body)), {
        p_email: worker.email, p_active_site_id: "site", p_active_business_area_id: "area", p_year: 2026,
      });
    }
    if (table.startsWith("mutual_shift_")) {
      maxMutualUrl = Math.max(maxMutualUrl, url.href.length);
      if (table === failedPage && url.searchParams.get("offset") === "1000") {
        return Response.json({ message: "simulated second-page failure" }, { status: 400 });
      }
    }
    if (table === "schedule_assignments" && url.searchParams.get("employee_id") === "eq.emp0") {
      for (const row of page) {
        assert.ok("assignment_date" in row);
        personalRows.push(String(row.assignment_date));
      }
    }
    return new Promise<Response>(resolve => {
      if (pending.length === 0) setImmediate(() => {
        const current = pending;
        pending = [];
        batches.push(current.map(request => request.table));
        for (const request of current) request.deliver();
      });
      pending.push({
        table, deliver: () => resolve(Response.json(table === "get_mutual_year_v1" ? {
          postingRows: tables.mutual_shift_postings, postingDates: tables.mutual_shift_posting_dates,
          applications: tables.mutual_shift_applications, applicationDates: tables.mutual_shift_application_dates,
        } : table === "get_overtime_months_v1" ? [month] : metricResult ?? page, { headers: { "content-range": range } })),
      });
    });
  } catch (error) {
    failure = error;
    throw error;
  }
};

async function budget<T>(name: string, calls: number, waves: number, read: () => Promise<T>) {
  batches = [];
  const result = await read();
  if (failure) throw failure;
  const actual = batches.flat().length;
  console.log(name, actual, "reads,", batches.length, "batches:", batches.map(w => w.length).join("+"));
  assert.ok((actual > 0 || calls === 0) && actual <= calls && batches.length <= waves, name + " exceeded budget");
  return result;
}

async function main() {
  const personal = await budget("personal", 6, 1, () => data.getPersonalScheduleView(month, worker));
  assert.equal(personalRows.filter(date => date.startsWith(month)).length, 15);
  assert.deepEqual(personalRows.filter(date => !date.startsWith(month)), ["2026-11-30"]);
  assert.equal(personal.status, "ready");
  assert.equal(personal.days.filter(day => !day.isOutsideMonth && day.code).length, 15);
  assert.equal((await data.getPersonalScheduleView(month, { ...worker, employeeId: null })).status, "unlinked");
  assert.equal((await data.getPersonalScheduleView(month, { ...worker, scheduleId: null })).status, "unassigned");
  assert.equal((await data.getPersonalScheduleView(month, { ...worker, scheduleId: "team2" })).status, "unassigned");

  const schedule = (viewer = worker) => data.getSchedulePageSnapshot(month, viewer, viewer.scheduleId);
  const view = await budget("team", 13, 2, schedule);
  assert.equal(view.schedules.length, 4);
  assert.equal(view.competencies.length, 20);
  assert.deepEqual(view.schedules.map(team => team.employees.length), [40, 0, 0, 0]);
  assert.equal(view.subSchedules.length, 0);
  assert.equal(Object.keys(view.assignmentIndex).filter(key => key.includes(":" + month)).length, 600);
  assert.equal(Object.keys(view.assignmentIndex).filter(key => key.startsWith("team0:emp0:" + month)).length, 15);
  assert.ok(!("assignments" in view || "projectedAssignments" in view));

  // The query, not just the selected label, must fall back to the home crew.
  const fourth = { ...leader, scheduleId: "team3", employeeId: "emp120" };
  for (const requested of [undefined, null, "removed", "sub:removed", "team1"]) {
    const selected = await data.getSchedulePageSnapshot(month, fourth, requested);
    const expected = requested === "team1" ? "team1" : "team3";
    assert.equal(selected.selectedScheduleId, expected);
    assert.equal(Object.keys(selected.assignmentIndex).filter(key => key.includes(":" + month)).length, 600);
    assert.ok(Object.keys(selected.assignmentIndex).every(key => key.startsWith(expected + ":")));
  }
  const missingHome = await data.getSchedulePageSnapshot(month, { ...fourth, scheduleId: null }, null);
  assert.equal(missingHome.selectedScheduleId, "team3");
  const unassigned = await data.getSchedulePageSnapshot(month, { ...leader, scheduleId: null, employeeId: null }, null);
  assert.equal(unassigned.selectedScheduleId, "team0");
  const all = await data.getSchedulePageSnapshot(month, fourth, "all");
  assert.equal(all.selectedScheduleId, "all");
  for (const team of all.schedules) {
    assert.equal(Object.keys(all.assignmentIndex).filter(key => key.startsWith(team.id + ":") && key.includes(":" + month)).length, 600);
  }

  const sub = await budget("sub", 10, 1, () => data.getSubSchedulesSnapshot(month, leader));
  assert.equal(sub.subSchedules[0].id, "sub1");
  await verifyScheduleCells();
  tables = makeFixtures();
  await verifyMutuals();
  tables = makeFixtures();
  const log = console.info;
  console.info = () => {};
  try {
    await verifyOvertime();
    await verifyOvertimeScopes();
  } finally {
    console.info = log;
  }
  tables = makeFixtures();
  tables.sub_schedule_competencies = [{ ...tables.schedule_competencies[0], sub_schedule_id: "sub1" }];
  tables.employees.push({ ...tables.employees[0], id: "removed", is_active: false });
  tables.profiles.push({ ...tables.profiles[0], id: "old", employee_id: "removed" });
  const [people, accounts] = await budget("personnel", 9, 1, () =>
    Promise.all([data.getPersonnelSnapshot(month, leader), data.getEmployeeAccounts(leader)]),
  );
  assert.deepEqual(people.unassignedEmployees.map(e => e.id), ["unassigned"]);
  assert.deepEqual(people.subSchedules[0].competencyIds, ["comp0"]);
  assert.deepEqual(people.schedules.map(team => team.employees.length), [40, 40, 40, 40]);
  assert.deepEqual(people.schedules[0].employees[0].competencyIds, ["comp0"]);
  assert.equal(accounts.length, 3);
  await verifyProfiles();
  tables = makeFixtures();
  await budget("admin-options", 2, 1, () => data.getAdminScopeOptions(admin));

  const metrics = async () => {
    const sections = loadMetricSections(month, leader);
    return Promise.all([sections.competencies, sections.overtime, sections.fatigue, sections.timeCodes]);
  };
  const cards = await budget("metrics", 21, 3, metrics);
  assert.equal(cards[1].summary.ytd.length, 4);
  assert.ok(cards[1].summary.ytd.every(card => card.overtimeShifts > 0));
  assert.doesNotMatch(JSON.stringify(cards), /assignmentHistory|overtimeHistory|qualifiedEmployees|allOvertimePeople|competencyIds/);
  process.env.SCHWIFTY_METRICS_RPC = "1";
  assert.deepEqual(await budget("metrics grouped", 7, 1, metrics), cards);
  process.env.SCHWIFTY_METRICS_RPC = "0";
  const history = () => data.getMetricsRange("2026-01-01", today, leader);
  assert.equal((await history()).main.length, 10500);
  await assert.rejects(data.getMetricsRange("2026-01-01", today, worker));
  const reference = await data.getMetricsReference(month, leader);
  const date = "2026-12-14";
  const projection = data.projectMetricsHistory(reference.homes, {
    main: ["emp0", "emp1"].map(employeeId => ({
      employeeId, date, scheduleId: "team0", competencyId: "comp0", timeCodeId: null,
    })),
    sub: [
      { employeeId: "emp0", date, subScheduleId: "sub1", code: "work", notes: "MUT|" },
      { employeeId: "emp1", date, subScheduleId: "missing", code: null },
    ],
    claims: [],
  });
  assert.deepEqual(projection.assignments, [{
    employeeId: "emp0", date, scheduleId: "team0", competencyId: null, timeCodeId: "work", notes: "MUT|",
  }]);
  for (const count of [1000, 1001]) {
    tables = makeFixtures(count);
    const { main: rows } = await budget("history " + count, 4, 2, history);
    assert.equal(rows.length, count);
    assert.equal(new Set(rows.map(row => row.employeeId + row.date)).size, count);
  }

  const logs: string[] = [];
  const original = console.info;
  console.info = line => logs.push(line);
  try {
    await Promise.all([
      measureLoader("metrics.history", leader.role, history),
      measureLoader("schedule.team", worker.role, schedule),
    ]);
    await assert.rejects(measureLoader("profile", worker.role, async () => {
      throw new Error("fixture-sensitive-value");
    }), /fixture-sensitive-value/);
    process.env.SCHWIFTY_PERF = "0";
    await measureLoader("profile", worker.role, () => data.getProfileSnapshot(worker));
  } finally {
    console.info = original;
  }
  assert.equal(logs.length, 3);
  assert.doesNotMatch(logs.join(" "), /fixture-sensitive-value|fixture.invalid|emp0|team0|employee_id|assignment_date|@/);
  const records = logs.map(line => JSON.parse(line));
  const historyTiming = records.find(row => row.loader === "metrics.history");
  assert.equal(historyTiming.reads.schedule_assignments.rows, 1001);
  assert.equal(historyTiming.reads.schedule_assignments.pages, 2);
  assert.equal(historyTiming.calls, 4);
  assert.equal(records.find(row => row.loader === "schedule.team").calls, 13);
  assert.equal(records.find(row => row.loader === "profile").completed, false);
  console.log("baseline passed");
}

async function verifyProfiles() {
  const link = tables.employee_competencies[0];
  tables.employee_competencies.push(
    { ...link, competency_id: "comp10" },
    { ...link, competency_id: "comp2", business_area_id: "other" },
    { ...link, competency_id: "out" },
    { ...link, employee_id: "unassigned" },
  );
  tables.competencies.push({ ...tables.competencies[0], id: "out", company_id: "outside" });
  const profile = await budget("profile", 2, 1, () => data.getProfileSnapshot(worker));
  assert.equal(profile.employee?.name, "0, Fixture");
  assert.equal(profile.schedule?.id, "team0");
  assert.equal(profile.schedule?.dayShiftDays, 3);
  assert.ok(!("employees" in profile.schedule!));
  assert.deepEqual(profile.competencies.map(c => c.id), ["comp0", "comp10"]);

  const unassigned = await data.getProfileSnapshot({ ...worker, employeeId: "unassigned", scheduleId: null });
  assert.equal(unassigned.employee?.id, "unassigned");
  assert.equal(unassigned.schedule, null);
  assert.deepEqual(unassigned.competencies.map(c => c.id), ["comp0"]);
  const empty = { employee: null, schedule: null, competencies: [] };
  const unlinked = await budget("unlinked profile", 0, 0, () =>
    data.getProfileSnapshot({ ...admin, employeeId: null }),
  );
  assert.deepEqual(unlinked, empty);
  assert.deepEqual(await data.getProfileSnapshot({ ...worker, employeeId: "other-area" }), empty);
  assert.deepEqual(await data.getProfileSnapshot({ ...admin, activeSiteId: "elsewhere" }), empty);
  tables.schedules[0].site_id = "elsewhere";
  assert.equal((await data.getProfileSnapshot(worker)).schedule, null);
  tables.employees[0].is_active = false;
  assert.deepEqual(await data.getProfileSnapshot(worker), empty);
}

async function verifyOvertime() {
  const board = await budget("overtime", 11, 2, () => data.getOvertimePageData(month, "invalid", worker));
  const cells = board.snapshot.assignments.filter(row => row.date.startsWith(month));
  assert.equal(cells.length, 2400);
  assert.equal(new Set(cells.map(row => row.employeeId + ":" + row.date)).size, 2400);
  assert.equal(board.snapshot.assignments.length, 2880);
  assert.deepEqual(board.availableMonths, [month]);
  assert.deepEqual(batches.map(b => b.length), [4, 7]);
  process.env.SCHWIFTY_OVERTIME_MONTHS_RPC = "1";
  const rpc = await budget("overtime RPC", 9, 2, () => data.getOvertimePageData(month, month, worker));
  process.env.SCHWIFTY_OVERTIME_MONTHS_RPC = "0";
  assert.deepEqual(rpc, board);
  assert.deepEqual(batches.map(b => b.length), [2, 7]);
  const manager = await budget("overtime posting window", 11, 2, () =>
    data.getOvertimePageData(month, "2027-12", leader),
  );
  assert.equal(manager.snapshot.month, "2027-12");
  assert.equal(manager.availableMonths.length, 13);
  assert.equal(batches[0].filter(table => table === "manual_overtime_postings").length, 2);

  // A dense partition still pages. A loan into a different crew must not get
  // dropped, and the board should never send the manager's free-text notes.
  const base = tables.schedule_assignments.at(-1)!;
  tables.schedule_assignments.push(...Array.from({ length: 20 }, (_, i) => ({
    ...base, employee_id: "emp" + i, schedule_id: "team2", assignment_date: "2026-12-18",
    notes: i === 0 ? "MUT|posting:one" : i === 1 ? "OT|claimant:emp1" : "private note",
  })));
  const dense = await budget("overtime overflow", 12, 3, () => data.getOvertimePageData(month, month, worker));
  const extra = dense.snapshot.assignments.filter(row => row.date === "2026-12-18");
  assert.equal(extra.length, 20);
  assert.equal(extra[0].notes, "MUT|posting:one");
  assert.equal(extra[1].notes, "OT|claimant:emp1");
  assert.equal(extra[2].notes, undefined);
  tables.schedules = [tables.schedules[0]];
  tables.schedule_assignments = [{
    ...base, schedule_id: "team0", employee_id: "emp0", assignment_date: "2026-11-30", shift_kind: "NIGHT",
  }];
  const prior = (await data.getOvertimePageData(month, month, worker)).snapshot;
  const team = prior.schedules[0];
  assert.ok(needsNightBeforeFirstDayShiftConfirmation(team.employees[0], team, prior, ["2026-12-01"], "DAY"));
  assert.ok(!needsNightBeforeFirstDayShiftConfirmation(team.employees[0], team, prior, ["2026-12-01"], "NIGHT"));
  tables = makeFixtures();
  tables.completed_sets = [];
  const empty = await data.getOvertimePageData(month, undefined, worker);
  assert.deepEqual(empty.availableMonths, [month]);
  const claim = { ...tables.schedule_assignments.at(-1)!, id: "a", employee_id: "emp0", assignment_date: "2027-02-01" };
  tables.overtime_claims = [
    ...Array.from({ length: 1001 }, (_, i) => ({ ...claim, id: "row" + i })),
    { ...claim, id: "later", assignment_date: "2027-03-01" },
    { ...claim, id: "other", assignment_date: "2027-04-01", business_area_id: "different" },
  ];
  const fallback = await data.getOvertimePageData(month, month, worker);
  assert.deepEqual(fallback.availableMonths, ["2027-02", "2027-03"]);
  assert.equal(fallback.snapshot.month, "2027-02");
  assert.equal((await data.getOvertimePageData(month, "2027-03", worker)).snapshot.month, "2027-03");
  assert.equal(futureReads, 0);

  tables.overtime_claims = [
    claim, { ...claim, id: "today", assignment_date: today },
    { ...claim, id: "out", business_area_id: "different" },
    { ...claim, id: "staff", employee_id: "emp1" },
  ];
  const future = (viewer = worker, id = "emp0") => data.getFutureOvertimeClaimsForEmployee(id, today, viewer);
  assert.deepEqual((await budget("My claims", 1, 1, () => future())).map(row => row.id), ["a"]);
  for (const viewer of [leader, admin]) {
    assert.deepEqual((await future(viewer, "emp1")).map(row => row.id), ["staff"]);
    await assert.rejects(future(viewer, "unassigned"));
    await assert.rejects(future(viewer, "other-area"));
  }
  await assert.rejects(future(worker, "emp1"));
  await assert.rejects(future({ ...worker, employeeId: null }));
  assert.equal(futureReads, 3);
  failClaims = true;
  await assert.rejects(future(), /Could not load overtime claims/);
  failClaims = false;
  assert.deepEqual((await future()).map(row => row.id), ["a"]);
}

async function verifyOvertimeScopes() {
  tables = makeFixtures(0);
  const extraArea = { business_area_id: "other" };
  const extraSite = { ...extraArea, site_id: "second" };
  const foreign = { company_id: "outside" };
  for (const [key, scope] of Object.entries({ extraArea, extraSite, foreign })) {
    tables.schedules.push({ ...tables.schedules[0], id: key, ...scope });
    tables.employees.push({ ...tables.employees[0], id: key, schedule_id: key, ...scope });
    tables.competencies.push({ ...tables.competencies[0], id: key, ...scope });
    tables.time_codes ??= [];
    tables.time_codes.push({ ...tables.competencies[0], id: key, ...scope });
    tables.sub_schedules.push({ ...tables.sub_schedules[0], id: key, ...scope });
    // A link to an in-scope row can itself be out of scope.
    tables.employee_competencies.push({ ...tables.employee_competencies[0], competency_id: key, ...scope });
    tables.schedule_competencies.push({ ...tables.schedule_competencies[0], competency_id: key, ...scope });
    tables.sub_schedule_competencies ??= [];
    tables.sub_schedule_competencies.push({
      ...tables.schedule_competencies[0], sub_schedule_id: "sub1", competency_id: key, ...scope,
    });
  }
  tables.employees.push({ ...tables.employees[0], id: "archived", is_active: false });
  const site = { ...admin, activeBusinessAreaId: null };
  const company = { ...site, activeSiteId: null };
  for (const viewer of [worker, leader, admin, site, company]) {
    const { snapshot } = await data.getOvertimePageData(month, month, viewer);
    const expected = viewer === company ? ["extraArea", "extraSite"] : viewer === site ? ["extraArea"] : [];
    const extraIds = (ids: string[]) => ids.filter(id => ["extraArea", "extraSite", "foreign", "archived"].includes(id));
    for (const rows of [snapshot.schedules, snapshot.competencies, snapshot.subSchedules, snapshot.timeCodes,
      snapshot.schedules.flatMap(team => team.employees)]) {
      assert.deepEqual(extraIds(rows.map(row => row.id)), expected);
    }
    assert.deepEqual(extraIds(snapshot.schedules[0].employees[0].competencyIds), expected);
    assert.deepEqual(extraIds(snapshot.schedules[0].competencyIds), expected);
    assert.deepEqual(extraIds(snapshot.subSchedules[0].competencyIds), expected);
  }

  tables = makeFixtures(0);
  tables.employees = Array.from({ length: 1001 }, (_, i) => ({ ...tables.employees[0], id: "emp" + i }));
  tables.employee_competencies.push(
    { ...tables.employee_competencies[0], employee_id: "emp1000" },
    { ...tables.employee_competencies[1], employee_id: "emp1000", ...extraArea },
  );
  const { snapshot } = await data.getOvertimePageData(month, month, worker);
  assert.equal(snapshot.schedules[0].employees.length, 1001);
  assert.deepEqual(snapshot.schedules[0].employees[1000].competencyIds, ["comp0"]);
}

async function verifyMutuals() {
  const initial = await budget("mutuals", 9, 3, () => data.getMutualsSnapshot(month, worker));
  assert.deepEqual(initial.postings[0].applications[0].dates, ["2027-01-01"]);
  assert.deepEqual(initial.settings, data.DEFAULT_MUTUAL_SETTINGS);
  process.env.SCHWIFTY_MUTUAL_YEAR_RPC = "1";
  try {
    const grouped = await budget("mutuals RPC", 5, 1, () => data.getMutualsSnapshot(month, worker));
    assert.deepEqual(grouped, initial);
  } finally {
    process.env.SCHWIFTY_MUTUAL_YEAR_RPC = "0";
  }
  const empty = await budget("empty mutuals", 5, 1, () => data.getMutualsSnapshot("2027-01", worker));
  assert.deepEqual(empty.postings, [], "application dates alone do not select a posting");

  const [post] = tables.mutual_shift_postings;
  const [date] = tables.mutual_shift_posting_dates;
  const [offer] = tables.mutual_shift_applications;
  const [offeredDate] = tables.mutual_shift_application_dates;
  tables.mutual_settings = [{
    ...post, max_shifts_per_posting: 4, posting_horizon_months: 18, require_leader_approval: false,
  }];
  tables.mutual_shift_posting_dates.push(
    { ...date, swap_date: "2027-01-01", shift_kind: "NIGHT" },
    { ...date, swap_date: "2026-12-30", shift_kind: "NIGHT" },
    { ...date, swap_date: "2026-12-29", business_area_id: "outside" },
    { ...date, posting_id: "other" },
  );
  tables.mutual_shift_postings.push({ ...post, id: "other", company_id: "outside" });
  tables.mutual_shift_applications.push(
    { ...offer, id: "withdrawn", status: "withdrawn", applicant_employee_id: "emp42", created_at: "2026-12-16" },
    { ...offer, id: "outside", business_area_id: "outside" },
  );
  tables.mutual_shift_application_dates.push(
    { ...offeredDate, application_id: "withdrawn", swap_date: "2027-01-05" },
    { ...offeredDate, swap_date: "2026-12-27", shift_kind: "DAY" },
    { ...offeredDate, swap_date: "2026-12-28", site_id: "outside" },
  );
  for (const status of ["open", "pending_leader_approval", "accepted", "cancelled"]) {
    post.status = status;
    post.accepted_application_id = status === "open" ? null : "application";
    post.owner_leader_approved_by_name = status === "accepted" ? "Leader" : null;
    offer.status = status === "open" ? "open" : "accepted";
    const current = await data.getMutualsSnapshot(month, leader);
    const next = await data.getMutualsSnapshot("2027-06", worker);
    assert.deepEqual(next.postings, current.postings);
    assert.deepEqual(current.settings, { maxShiftsPerPosting: 4, postingHorizonMonths: 18, requireLeaderApproval: false });
    assert.equal(current.postings.length, 1);
    const [swap] = current.postings;
    assert.equal(swap.status, status);
    assert.equal(swap.acceptedApplicationId, post.accepted_application_id);
    assert.equal(swap.ownerLeaderApprovedByName, post.owner_leader_approved_by_name);
    assert.deepEqual(swap.dates, ["2026-12-30", "2026-12-31", "2027-01-01"]);
    assert.deepEqual(swap.shiftKinds, ["NIGHT", "DAY", "NIGHT"]);
    assert.deepEqual(swap.applications.map(a => a.status), ["withdrawn", offer.status]);
    assert.deepEqual(swap.applications[1].dates, ["2026-12-27", "2027-01-01"]);
    assert.deepEqual(swap.applications[1].shiftKinds, ["DAY", "NIGHT"]);
  }
  tables.mutual_shift_applications = [];
  const noOffers = await budget("mutuals without applications", 8, 2, () => data.getMutualsSnapshot(month, leader));
  assert.deepEqual(noOffers.postings[0].applications, []);

  // One more than the page cap with ties on the date ordering key.
  tables = makeFixtures(0);
  const posts = Array.from({ length: 1001 }, (_, i) => ({
    ...tables.mutual_shift_postings[0], id: "mutual-post-" + String(i).padStart(36, "0"),
  }));
  tables.mutual_shift_postings = posts;
  tables.mutual_shift_posting_dates = posts.map(p => ({ ...date, posting_id: p.id }));
  tables.mutual_shift_applications = posts.map((_, i) => ({
    ...offer, posting_id: posts[0].id, id: "mutual-app-" + String(i).padStart(36, "0"),
  }));
  tables.mutual_shift_application_dates = tables.mutual_shift_applications.map(a => ({
    ...offeredDate, application_id: a.id,
  }));
  const large = await budget("mutuals large year", 59, 17, () => data.getMutualsSnapshot(month, admin));
  assert.deepEqual(large.postings.map(p => p.id), posts.map(p => p.id));
  assert.equal(large.postings[0].applications.length, 1001);
  assert.ok(large.postings[0].applications.every(a => a.dates[0] === "2027-01-01"));
  assert.ok(maxMutualUrl < 6000, "mutual request exceeds URL budget");
  failedPage = "mutual_shift_posting_dates";
  await assert.rejects(data.getMutualsSnapshot(month, worker), /Could not load all mutual shifts/);
  failedPage = undefined;
}

async function verifyScheduleCells() {
  const scope = { company_id: "company", site_id: "site", business_area_id: "area" };
  const cell = {
    ...scope, schedule_id: "team0", employee_id: "emp0", shift_kind: "NIGHT", assignment_date: "2026-12-19",
    competency_id: "comp0", time_code_id: null, notes: "Night work",
  };
  tables.sub_schedules[0].summary_time_code_id = "summary";
  tables.time_codes = [
    { ...scope, id: "summary", code: "BH", label: "Baghouse", work_status: "working" },
    { ...scope, id: "leave", code: "V", label: "Vacation", work_status: "off" },
  ];
  tables.sub_schedule_assignments = [
    { ...cell, id: "task", sub_schedule_id: "sub1", assignment_date: "2026-12-01", notes: "Cover" },
  ];
  tables.schedule_assignments.push(
    cell,
    { ...cell, assignment_date: "2026-12-20", schedule_id: "team1", notes: "OT|claimant:emp0|claim:comp0" },
    { ...cell, assignment_date: "2026-12-21", competency_id: null, time_code_id: "leave" },
    { ...cell, assignment_date: "2026-12-22", business_area_id: "legacy" },
    { ...cell, assignment_date: "2026-12-23", schedule_id: "outside" },
    { ...cell, employee_id: "emp42", notes: null },
    { ...cell, employee_id: "emp81", notes: "MUT|posting:post|target:team0|partner:emp0" },
    { ...cell, employee_id: "emp121", notes: "LOAN|id:test|role:target|source:team3|target:team0|comp:comp0" },
  );
  tables.overtime_claims = [{ ...cell, id: "claim", employee_id: "emp41" }];
  tables.schedule_employee_order = [
    { ...scope, schedule_id: "team0", employee_id: "emp7", sort_order: 1 },
    { ...scope, schedule_id: "team1", employee_id: "emp47", sort_order: 1 },
  ];
  const personal = await data.getPersonalScheduleView(month, worker);
  const day = (n: string) => personal.days.find(d => d.date === month + "-" + n)!;
  assert.equal(day("01").code, "BH");
  assert.equal(day("01").notes, "Cover");
  assert.equal(day("01").subScheduleName, "Fixture sub");
  assert.equal(day("02").shiftLabel, "Day shift");
  assert.equal(day("19").shiftLabel, "Night shift");
  assert.equal(day("20").awayScheduleName, "602");
  assert.equal(day("20").code, "1");
  assert.equal(day("21").shiftLabel, "Vacation");
  assert.equal(day("21").isWorking, false);
  assert.equal(day("22").code, "1", "scoped employee and shift override stale assignment metadata");
  assert.equal(day("23").code, "");
  const team = await data.getSchedulePageSnapshot(month, leader);
  assert.deepEqual(team.scheduleEmployeeOrderBySchedule, { team0: ["emp7"] });
  assert.deepEqual(team.schedules.map(s => s.employees.length), [40, 2, 1, 1]);
  assert.ok(!("email" in team.schedules[0].employees[0]));
  assert.equal(team.assignmentIndex["team0:emp0:2026-12-01"], undefined);
  assert.equal(team.assignmentIndex["team0:emp0:2026-12-22"].competencyId, "comp0");
  assert.equal(team.projectedAssignmentIndex["team0:emp0:2026-12-01"].timeCodeId, "summary");
  assert.equal(team.projectedAssignmentIndex["team0:emp0:2026-12-20"].awayScheduleName, "602");
  assert.equal(team.projectedAssignmentIndex["team0:emp0:2026-12-23"], undefined);
  assert.deepEqual(team.visitorKeys, ["emp42", "emp81", "emp121"].map(id => "team0:" + id + ":2026-12-19"));
  assert.equal(team.claimsByScheduleDateCompetency["team0:2026-12-19:comp0"][0].employeeId, "emp41");
  assert.equal(team.completedSetDateKeys.length, 6);
  assert.equal(await data.getTemporaryLoanSchedules(worker), null);
  const choices = await data.getTemporaryLoanSchedules(leader);
  assert.deepEqual(choices?.map(s => s.employees.length), [40, 40, 40, 40]);
  assert.deepEqual(choices?.[1].employees[0].competencyIds, ["comp0"]);

  // Shift 2's June 2-4 Post 13 falls inside a longer completed set.
  const dates = ["2026-06-02", "2026-06-03", "2026-06-04"];
  tables.schedules[1].start_date = "2026-05-30";
  tables.completed_sets.push({
    ...scope, schedule_id: "team1", month_key: "2026-05", start_date: "2026-05-30", end_date: dates[2],
  });
  for (const date of ["2026-05-29", "2026-05-30", ...dates]) {
    tables.schedule_assignments.push({
      ...cell, employee_id: "emp40", schedule_id: "team1", assignment_date: date, competency_id: "comp12",
    });
  }
  const june = await data.getSchedulePageSnapshot("2026-06", leader, "team1");
  assert.equal(june.assignmentIndex["team1:emp40:2026-05-29"], undefined);
  assert.equal(june.assignmentIndex["team1:emp40:2026-05-30"].competencyId, "comp12");
  assert.ok(isCompletedSetCoveringDates(june.completedSets, "team1", dates));
  for (const date of dates) {
    assert.ok(june.completedSetDateKeys.includes(date));
    assert.equal(june.assignmentIndex["team1:emp40:" + date].competencyId, "comp12");
  }
  const may = await data.getSchedulePageSnapshot("2026-05", leader, "team1");
  assert.equal(may.assignmentIndex["team1:emp40:2026-06-04"].competencyId, "comp12");
}

void main();
