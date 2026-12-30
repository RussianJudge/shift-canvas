// The real route handlers with local fixture responses for both remote services.
const assert = require("node:assert/strict");
const { createMobileSession } = require("../../lib/mobile-session.ts");
const { makeFixtures, fixtureRead } = require("../performance-fixture.ts");
const { POST, GET, DELETE } = require("../../app/api/mobile/push/route.ts");
const { POST: deliver } = require("../../app/api/internal/mobile-push/route.ts");

const session = createMobileSession();
const tables = makeFixtures(0);
const pushToken = "ExponentPushToken[test-device]";
const secret = "fixture-secret".repeat(4);
process.env.SCHWIFTY_PUSH_SECRET = secret;
process.env.EXPO_ACCESS_TOKEN = "fixture-expo";
process.env.VERCEL_ENV = "production";
tables.mobile_sessions = [{ user_id: "worker", token_hash: session.tokenHash, expires_at: session.expiresAt }];
tables.mobile_push_devices = [];
const jobs = ["overtime_posted", "overtime_removed", "schedule_loan", "mutual_approval"].map((kind, i) => ({
  kind, job_id: "job" + i, lease_id: "lease" + i, attempt: 1, expo_token: pushToken + i,
  ticket_id: null, body: "private details", notification_id: "private-id",
}));
const pending = ["one", "two", "three"].map(ticket_id => ({ ...jobs[0], job_id: ticket_id, ticket_id }));
let queue = [...jobs, ...pending];
let outcomes, deliveries, registered, deleted, receipts;
let fail = false;
globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  const body = init.body && JSON.parse(init.body);
  if (url.origin === "https://exp.host") {
    assert.equal(init.headers.Authorization, "Bearer fixture-expo");
    if (fail) return Response.json({}, { status: 429 });
    if (url.pathname.endsWith("/getReceipts")) {
      receipts = body.ids;
      return Response.json({ data: { one: { status: "ok" },
        two: { status: "error", details: { error: "DeviceNotRegistered" } } } });
    }
    assert.equal(url.pathname, "/--/api/v2/push/send");
    deliveries = body;
    return Response.json({ data: [{ status: "ok", id: "ticket" },
      { status: "error", details: { error: "DeviceNotRegistered" } },
      { status: "error", details: { error: "MessageRateExceeded" } },
      { status: "ok", id: "other-ticket" }] });
  }
  assert.equal(url.origin, "https://fixture.invalid");
  switch (url.pathname.split("/").at(-1)) {
    case "register_mobile_push":
      registered = body;
      return Response.json(true);
    case "claim_mobile_push": return Response.json(queue);
    case "finish_mobile_push":
      outcomes = body.p_results;
      return new Response(null, { status: 204 });
    case "mobile_push_devices":
      if (init.method === "DELETE") {
        deleted = url.searchParams.get("session_hash");
        return new Response(null, { status: 204 });
      }
  }
  const { page } = fixtureRead(tables, url);
  return Response.json(page);
};

const request = (method, body, token = session.token) => new Request("https://fixture.invalid/push", {
  method, headers: { Authorization: "Bearer " + token }, body: JSON.stringify(body),
});
async function run() {
  assert.equal((await GET(request("GET", undefined, "invalid"))).status, 401);
  assert.equal((await POST(request("POST", { token: pushToken, employeeId: "emp1" }))).status, 400);
  assert.equal((await POST(request("POST", { token: "wrong" }))).status, 400);
  assert.equal(registered, undefined);
  assert.deepEqual(await (await GET(request("GET"))).json(), { enabled: false, available: true });
  assert.equal((await POST(request("POST", { token: pushToken }))).status, 200);
  assert.deepEqual(registered, { p_session: session.tokenHash, p_token: pushToken });
  tables.mobile_push_devices.push({ id: "device", employee_id: "emp0", session_hash: session.tokenHash });
  assert.deepEqual(await (await GET(request("GET"))).json(), { enabled: true, available: true });
  tables.profiles[0].employee_id = null;
  assert.equal((await POST(request("POST", { token: pushToken }))).status, 401);
  tables.profiles[0].role = "admin";
  assert.equal((await POST(request("POST", { token: pushToken }))).status, 403);
  assert.equal((await DELETE(request("DELETE"))).status, 200);
  assert.equal(deleted, "eq." + session.tokenHash);

  assert.equal((await deliver(request("POST"))).status, 401);
  process.env.VERCEL_ENV = "preview";
  assert.equal((await deliver(request("POST", {}, secret))).status, 503);
  assert.equal(deliveries, undefined);
  process.env.VERCEL_ENV = "production";
  assert.deepEqual(await (await deliver(request("POST", {}, secret))).json(), { processed: 7, failed: 0 });
  assert.equal(deliveries.length, 4);
  assert.deepEqual(deliveries.map(row => row.to), jobs.map(row => row.expo_token));
  assert.deepEqual(deliveries[0].data, { screen: "inbox" });
  assert.doesNotMatch(JSON.stringify(deliveries), /private|lease|job|employee/);
  assert.deepEqual(receipts, ["one", "two", "three"]);
  assert.deepEqual(outcomes.map(r => r.outcome),
    ["receipt", "unregistered", "retry", "receipt", "done", "unregistered", "retry"]);
  assert.equal(outcomes[0].ticket_id, "ticket");
  assert.equal(outcomes[0].lease_id, "lease0");
  fail = true;
  queue = [jobs[0], { ...jobs[1], attempt: 5 }];
  assert.equal((await deliver(request("POST", {}, secret))).status, 200);
  assert.deepEqual(outcomes.map(r => r.outcome), ["retry", "failed"]);
  console.log("mobile push passed");
}

run().catch(error => { console.error(error); process.exitCode = 1; });
