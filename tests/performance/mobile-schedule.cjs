const assert = require("node:assert/strict");
const { makeFixtures, fixtureRead } = require("../performance-fixture.ts");
const { createMobileSession } = require("../../lib/mobile-session.ts");
const { GET } = require("../../app/api/mobile/schedule/route.ts");

const session = createMobileSession();
const tables = makeFixtures(160);
tables.mobile_sessions = [{ user_id: "worker", token_hash: session.tokenHash, expires_at: session.expiresAt }];
tables.schedules[2].is_active = false;
tables.schedules[3].business_area_id = "other";
tables.schedule_employee_order = [{ ...tables.schedules[1], schedule_id: "team1", employee_id: "emp42", sort_order: 0 }];
const reads = [];
globalThis.fetch = async input => {
  const url = new URL(input);
  assert.equal(url.origin, "https://fixture.invalid");
  const { table, page, range } = fixtureRead(tables, url);
  reads.push({ table, params: url.searchParams });
  return Response.json(page, { headers: { "content-range": range } });
};

async function schedule(query = "", status = 200) {
  reads.length = 0;
  const response = await GET(new Request("https://fixture.invalid/api/mobile/schedule?week=2026-12-14" + query, {
    headers: { Authorization: "Bearer " + session.token },
  }));
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  return body;
}

async function run() {
  const home = await schedule();
  assert.equal(home.teamId, "team0");
  assert.equal(home.personal.length, 21);
  assert.deepEqual(home.teams, [{ id: "team0", name: "601" }, { id: "team1", name: "602" }]);
  const away = await schedule("&team=team1");
  assert.equal(away.teamId, "team1");
  assert.equal(away.homeTeamId, "team0");
  assert.equal(away.teamName, "602");
  assert.equal(away.hasPersonal, true);
  assert.equal(away.personal, null);
  assert.equal(away.roster.length, 40);
  assert.equal(away.roster[0].name, "Fixture 42");
  assert.equal(away.roster[0].week[1].code, "3");
  assert.ok(away.roster.every(row => row.week.length === 7));
  assert.doesNotMatch(JSON.stringify(away), /employeeId|@example|notes|emp42/);
  const assignments = reads.filter(read => read.table === "schedule_assignments");
  assert.equal(assignments.length, 2);
  for (const { params } of assignments) {
    assert.deepEqual(params.getAll("assignment_date"), ["gte.2026-12-14", "lte.2026-12-20"]);
    assert.match(params.get("schedule_id"), /^(eq|neq)\.team1$/);
  }
  assert.equal(reads.find(read => read.table === "schedule_employee_order").params.get("schedule_id"), "eq.team1");
  assert.deepEqual(await schedule(), home);

  for (const id of ["team2", "team3", "unknown"]) {
    const missing = await schedule("&team=" + id, 404);
    assert.deepEqual(Object.keys(missing), ["error"]);
    assert.ok(!reads.some(read => read.table === "schedule_assignments"));
  }
  await schedule("&team=", 400);
  await schedule("&team=team0&team=team1", 400);
  tables.profiles[0].employee_id = "unassigned";
  assert.deepEqual((await schedule()).teams, []);
  await schedule("&team=team1", 404);
  tables.mobile_sessions[0].user_id = "leader";
  tables.profiles[1].employee_id = null;
  await schedule("&team=team1", 401);
  tables.mobile_sessions[0].user_id = "admin";
  tables.profiles[2].employee_id = null;
  const admin = await schedule("&team=team1");
  assert.equal(admin.hasPersonal, false);
  assert.equal(admin.teamId, "team1");
  assert.equal(admin.personal, null);
  console.log("mobile schedule passed");
}

run().catch(error => { console.error(error); process.exitCode = 1; });
