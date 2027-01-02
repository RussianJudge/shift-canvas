import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import type { AppRole } from "../../lib/types";
import { fixtureMetrics, fixtureRead, fixtureSession, makeFixtures, month } from "../performance-fixture";

const cases: [AppRole, string, string][] = [
  ["worker", "personal", "/schedule?scope=mine&month=" + month],
  ["leader", "team", "/schedule?schedule=team0&month=" + month],
  ["leader", "sub", "/schedule?schedule=sub%3Asub1&month=" + month],
  ["worker", "overtime", "/overtime?month=" + month],
  ["worker", "mutuals", "/mutuals?month=" + month],
  ["leader", "personnel", "/personnel"],
  ["worker", "profile", "/profile"],
  ["admin", "metrics", "/metrics?month=" + month],
];

async function local(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return "http://127.0.0.1:" + address.port;
}

const secret = randomBytes(32).toString("hex");
function fixtureCookie(role: AppRole, version = 3) {
  const payload = Buffer.from(JSON.stringify({ version, payload: fixtureSession(role) })).toString("base64url");
  return "shift-canvas-session=" + payload + "." + createHmac("sha256", secret).update(payload).digest("base64url");
}

function percentile(values: number[], p: number) {
  return Math.round([...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1]);
}

async function main() {
  const samples = Number(process.env.PERF_RUNS ?? 20);
  const delay = Number(process.env.PERF_FIXTURE_DELAY_MS ?? 0);
  // Leave session validation fast while exercising a slow streaming Team return.
  const gridDelay = Number(process.env.PERF_PREVIEW_GRID_DELAY_MS ?? 0);
  assert(Number.isInteger(gridDelay) && gridDelay >= 0 && gridDelay <= 30000);
  assert(Number.isInteger(samples) && samples > 0 && samples <= 100);
  assert(Number.isFinite(delay) && delay >= 0 && delay <= 500);
  const tables = makeFixtures();
  const rpc = process.env.SCHWIFTY_SESSION_RPC === "1";
  const overtimeRpc = process.env.SCHWIFTY_OVERTIME_MONTHS_RPC === "1";
  const metricsRpc = process.env.SCHWIFTY_METRICS_RPC === "1";
  let historyGate: Promise<void> | undefined;
  let futureReads = 0;
  let sessionGate: Promise<void> | undefined;
  let optionsGate: Promise<void> | undefined;
  let failSession = false;
  let failGrid = false;
  let reads = 0;
  const database = createServer(async (req, res) => {
    const url = new URL(req.url!, "http://localhost");
    const sessionRead = rpc && req.method === "POST" && url.pathname === "/rest/v1/rpc/get_workspace_session_v2";
    const monthsRead = overtimeRpc && req.method === "POST" && url.pathname === "/rest/v1/rpc/get_overtime_months_v1";
    if (url.pathname === "/rest/v1/overtime_claims" && url.searchParams.get("assignment_date")?.startsWith("gt.")) {
      futureReads++;
    }
    const metricRead = metricsRpc && req.method === "POST" && url.pathname === "/rest/v1/rpc/get_metrics_range_v1";
    if (!sessionRead && !monthsRead && !metricRead && (!url.pathname.startsWith("/rest/v1/") || !["GET", "HEAD"].includes(req.method ?? ""))) {
      res.writeHead(405).end();
      return;
    }
    reads++;
    if (url.pathname === "/rest/v1/schedule_assignments") {
      if (failGrid) {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ message: "fixture grid failure" }));
        return;
      }
      if (preview && gridDelay) await new Promise(resolve => setTimeout(resolve, gridDelay));
    }
    if (optionsGate && url.pathname === "/rest/v1/sites" && url.searchParams.has("company_id")) {
      await optionsGate;
    }
    let result;
    if (metricRead) {
      let body = "";
      for await (const chunk of req) body += chunk;
      const { p_start, p_end } = JSON.parse(body);
      if (p_start === "2026-01-01") await historyGate;
      result = { page: fixtureMetrics(tables, p_start, p_end), range: "0-0/*" };
    } else if (monthsRead) {
      result = { page: [month], range: "0-0/*" };
    } else if (sessionRead) {
      await sessionGate;
      let body = "";
      for await (const chunk of req) body += chunk;
      const params = JSON.parse(body);
      assert.match(params.p_email, /^(worker|leader|admin)@example\.invalid$/);
      const profile = tables.profiles.find(row => row.email === params.p_email && row.id === params.p_profile);
      const employee = tables.employees.find(row => row.id === profile?.employee_id);
      const shift = tables.schedules.find(row => row.id === employee?.schedule_id);
      assert.deepEqual(params, {
        p_email: params.p_email, p_profile: params.p_email.split("@")[0], p_active_site_id: "site", p_active_business_area_id: "area",
      });
      if (failSession) {
        res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ message: "fixture failure" }));
        return;
      }
      result = {
        page: profile ? [{ ...profile, schedule_id: shift?.id ?? null, schedule_name: shift?.name ?? null,
          company_name: "Company", site_name: "Site", business_area_name: "Area" }] : [],
        range: profile ? "0-0/*" : "*/0",
      };
    } else {
      if (url.searchParams.get("assignment_date") === "gte.2026-01-01") await historyGate;
      result = fixtureRead(tables, url);
    }
    const { page, range } = result;
    const send = () => {
      res.setHeader("content-type", "application/json");
      res.setHeader("content-range", req.method === "HEAD" ? "*/0" : range);
      res.end(JSON.stringify(page));
    };
    if (delay) setTimeout(send, delay);
    else send();
  });

  // Bind both origins ourselves. There is deliberately no target URL option.
  const fixtureOrigin = await local(database);
  Object.assign(process.env, {
    NODE_ENV: "production", NEXT_PUBLIC_SUPABASE_URL: fixtureOrigin,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: "fixture", SUPABASE_SERVICE_ROLE_KEY: "fixture",
    SHIFT_CANVAS_SESSION_SECRET: secret, RESEND_API_KEY: "", SCHWIFTY_PERF: "1", SCHWIFTY_MUTUAL_YEAR_RPC: "0",
    SCHWIFTY_OVERTIME_MONTHS_RPC: overtimeRpc ? "1" : "0",
    SCHWIFTY_METRICS_RPC: metricsRpc ? "1" : "0",
  });
  // Next inlines NEXT_PUBLIC_* at build time. Rewrite only the dedicated
  // benchmark build's sentinel origin and reject non-local fetches entirely.
  const realFetch = globalThis.fetch;
  let origin = "";
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === "http://127.0.0.1:1") {
      return realFetch(fixtureOrigin + url.pathname + url.search, init);
    }
    if (url.origin !== fixtureOrigin && url.origin !== origin) {
      throw new Error("Unexpected origin. Run npm run build:perf before the benchmark.");
    }
    return realFetch(input, init);
  };
  const { default: next } = await import("next");
  const app = next({ dev: false, hostname: "127.0.0.1" });
  const handle = app.getRequestHandler();
  const preview = process.argv.includes("--preview");
  const http = createServer((req, res) => {
    if (preview) {
      if (req.method !== "GET" || req.headers.host !== new URL(origin).host) {
        res.writeHead(405).end();
        return;
      }
      req.headers.cookie = fixtureCookie("admin");
    }
    return handle(req, res);
  });
  const log = console.info;
  let calls = 0, dispatched = 0, failures = 0;
  const sessions: number[] = [];
  const scheduleLoads: string[] = [];
  let adminOptions = 0;
  console.info = (line, ...extra) => {
    if (typeof line !== "string" || !line.startsWith('{"event":"workspace.loader"')) return log(line, ...extra);
    const entry = JSON.parse(line);
    if (entry.loader === "session") sessions.push(entry.calls);
    if (entry.loader.startsWith("schedule.")) scheduleLoads.push(entry.loader);
    if (entry.loader === "admin-options") adminOptions++;
    calls += entry.calls;
    dispatched += entry.httpRequests;
    if (!entry.completed || Object.values<{ errors: number }>(entry.reads).some(read => read.errors)) failures++;
    if (process.env.PERF_VERBOSE) log(line);
  };
  try {
    await app.prepare();
    origin = await local(http);
    if (preview) {
      console.log("Read-only fixture preview for 10 minutes:", origin + cases[0][2]);
      await new Promise<void>(resolve => {
        const timeout = setTimeout(resolve, 600000);
        process.once("SIGINT", () => { clearTimeout(timeout); resolve(); });
      });
      return;
    }
    const report = [];
    for (const [role, name, path] of cases) {
      const durations = [], firstBytes = [], bytes = [], requests = [], fetches = [];
      for (let i = 0; i <= samples; i++) {
        calls = dispatched = failures = reads = 0;
        sessions.length = scheduleLoads.length = adminOptions = 0;
        const start = performance.now();
        const response = await realFetch(origin + path, {
          redirect: "error", headers: { cookie: fixtureCookie(role) }, signal: AbortSignal.timeout(30000),
        });
        const headers = performance.now();
        const body = await response.text();
        const end = performance.now();
        assert.equal(response.status, 200);
        const digests = Array.from(body.matchAll(/data-dgst="([^"]*)"/g), m => m[1]);
        assert.deepEqual(digests.filter(d => d !== "BAILOUT_TO_CLIENT_SIDE_RENDERING"), [], name);
        assert.ok(!body.includes("NEXT_REDIRECT") && body.includes("workspace-content"), name + " shell");
        assert.ok(reads > 0, "expected loopback reads");
        assert.equal(failures, 0, name + " failed loader");
        if (name === "metrics") {
          assert.doesNotMatch(body, /assignmentHistory|overtimeHistory|qualifiedEmployees|allOvertimePeople/);
          assert.match(body, /Overtime Incurred By Team/);
          assert.match(body, /Shift Fragility/);
          assert.match(body, /Time Code Usage By Team/);
        }
        if (name === "overtime") {
          assert.equal(futureReads, 0);
          assert.ok(!body.includes("futureOvertimeClaims"));
          assert.match(body, /My claims/);
        }
        assert.deepEqual(sessions, [1], name + " session reads");
        if (path.startsWith("/schedule?")) {
          assert.deepEqual(scheduleLoads, ["schedule." + (name === "personal" ? "mine" : name)]);
        }
        assert.equal(adminOptions, role === "admin" ? 1 : 0, name + " admin options");
        assert.equal(body.includes("Viewing Context"), role === "admin", name + " scope controls");
        assert.equal(dispatched, reads, name + " transport count");
        assert.ok(calls >= reads, name + " logical fetch count");
        if (i === 0) continue; // One discarded warm-up per route.
        firstBytes.push(headers - start);
        durations.push(end - start);
        bytes.push(Buffer.byteLength(body));
        requests.push(reads);
        fetches.push(calls);
      }
      report.push({
        name, role, calls: percentile(fetches, 0.5), reads: percentile(requests, 0.5), decodedBytes: percentile(bytes, 0.5),
        headersP50: percentile(firstBytes, 0.5), headersP75: percentile(firstBytes, 0.75),
        completeP50: percentile(durations, 0.5), completeP75: percentile(durations, 0.75),
      });
    }
    console.log("Loopback fixture, warm full documents only. Session RPC:", rpc, "samples:", samples, "delay per read (ms):", delay);
    console.table(report);
    const worker = { headers: { cookie: fixtureCookie("worker") } };
    const unauthenticated = await realFetch(origin + "/api/mutuals?month=" + month);
    assert.equal(unauthenticated.status, 401);
    const missingMonth = await realFetch(origin + "/api/mutuals", worker);
    assert.equal(missingMonth.status, 400);
    tables.mutual_shift_posting_dates.push({
      ...tables.mutual_shift_posting_dates[0], swap_date: "2027-01-02", shift_kind: "NIGHT",
    });
    for (const key of [month, "2027-06", "2028-01"]) {
      const board = await realFetch(origin + "/mutuals?month=" + key, worker);
      assert.equal(board.status, 200);
      const html = await board.text();
      const response = await realFetch(origin + "/api/mutuals?month=" + key, worker);
      assert.equal(response.status, 200);
      const snapshot = await response.json();
      assert.equal(snapshot.month, key);
      if (key.startsWith("2028")) {
        assert.deepEqual(snapshot.postings, []);
        assert.match(html, /No open mutuals\./);
      } else {
        assert.equal(snapshot.postings.length, 1);
        assert.deepEqual(snapshot.postings[0].dates, ["2026-12-31", "2027-01-02"]);
        assert.deepEqual(snapshot.postings[0].applications[0].dates, ["2027-01-01"]);
        assert.match(html, /Dec 31, 2026/);
        assert.match(html, /Jan 2, 2027/);
        assert.match(html, /Jan 1, 2027/);
      }
    }
    const profile = await realFetch(origin + "/profile", worker);
    const profileHtml = await profile.text();
    assert.match(profileHtml, /0, Fixture/);
    assert.match(profileHtml, /Send password link/);
    assert.doesNotMatch(profileHtml, /1, Fixture/);
    const leader = tables.profiles.find(p => p.role === "leader")!;
    leader.employee_id = null;
    const denied = await realFetch(origin + "/profile", { headers: { cookie: fixtureCookie("leader") } });
    assert.match(await denied.text(), /sign-in|Sign In/);
    leader.employee_id = "unassigned";
    const unlinked = await realFetch(origin + "/profile", { headers: { cookie: fixtureCookie("leader") } });
    const unlinkedHtml = await unlinked.text();
    assert.match(unlinkedHtml, /No assigned shift/);
    assert.match(unlinkedHtml, /Send password link/);
    console.log("Mutual year page/API parity and linked/unlinked profile checks passed.");
    async function teamPage(schedule = "", role: AppRole = "leader") {
      scheduleLoads.length = 0;
      const response = await realFetch(origin + "/schedule?scope=team&month=" + month + schedule, {
        headers: { cookie: fixtureCookie(role) }, signal: AbortSignal.timeout(30000),
      });
      assert.equal(response.status, 200);
      return response.text();
    }
    const defaultTeam = await teamPage();
    assert.ok(defaultTeam.includes('class="schedule-switch__trigger-label">601<'), "default to the first visible shift");
    assert.ok(!defaultTeam.includes("All shifts overview"));
    failGrid = true;
    try {
      const failed = await teamPage("&schedule=team1");
      assert.match(failed, /Could not load the latest schedule/);
      assert.match(failed, />Retry</);
      assert.doesNotMatch(failed, /Set builder|Temporary loan|fixture grid failure/);
    } finally {
      failGrid = false;
    }
    const retried = await teamPage("&schedule=team1");
    assert.match(retried, /class="schedule-switch__trigger-label">602</);
    assert.match(retried, /Set builder/);
    assert.deepEqual(scheduleLoads, ["schedule.team"]);
    console.log("Team failure stayed read-only and retry loaded one fresh board.");
    const forbidden = await teamPage("&schedule=sub%3Asub1", "worker");
    assert.deepEqual(scheduleLoads, ["schedule.team"]);
    assert.ok(!forbidden.includes("Fixture sub"));
    const stale = await teamPage("&schedule=sub%3Aremoved");
    assert.ok(stale.includes('class="schedule-switch__trigger-label">601<'));
    const subs = tables.sub_schedules;
    tables.sub_schedules = [{ ...subs[0], is_archived: true }];
    const archived = await teamPage("&schedule=sub%3Asub1");
    assert.deepEqual(scheduleLoads, ["schedule.sub"]);
    assert.ok(archived.includes("Archived sub-schedules stay visible for history but cannot be edited."));
    tables.sub_schedules = [];
    const empty = await teamPage("&schedule=sub%3A");
    assert.deepEqual(scheduleLoads, ["schedule.sub"]);
    assert.ok(empty.includes("No sub-schedules yet."));
    tables.sub_schedules = subs;
    const overview = await teamPage("&schedule=all");
    assert.deepEqual(scheduleLoads, ["schedule.all"]);
    assert.ok(overview.includes("All shifts overview"));
    assert.equal(overview.match(/class="all-shifts-divider__label"/g)?.length, 4);
    assert.equal(overview.match(/all-shifts-cell [^"]*">\d+</g)?.length, 2400);
    scheduleLoads.length = 0;
    const print = await realFetch(origin + "/schedule/print?month=" + month, {
      headers: { cookie: fixtureCookie("leader") }, signal: AbortSignal.timeout(30000),
    });
    assert.equal(print.status, 200);
    assert.equal((await print.text()).match(/class="print-schedule-sheet"/g)?.length, 4);
    assert.deepEqual(scheduleLoads, ["schedule.print"]);
    console.log("Schedule dispatch, default team, all four populated shifts and print passed.");
    let release!: () => void;
    historyGate = new Promise<void>(resolve => { release = resolve; });
    try {
      const response = await realFetch(origin + "/metrics?month=" + month, {
        headers: { cookie: fixtureCookie("admin") }, signal: AbortSignal.timeout(10000),
      });
      const stream = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let html = "";
      while (!html.includes("Competencies By Team") || !html.includes("Fatigue Potential")) {
        const { done, value } = await stream.read();
        assert.ok(!done, "Missing independent metrics sections");
        html += value;
      }
      assert.doesNotMatch(html, /Overtime Incurred By Team|Shift Fragility/);
      release();
      while (!(await stream.read()).done) { /* drain */ }
      console.log("Competencies and fatigue streamed before older history.");
    } finally {
      release();
    }
    const cookie = fixtureCookie("admin");
    if (rpc) {
      // Block the database rather than comparing wall times. First the neutral
      // shell, then the authenticated nav, must stream without the next result.
      let releaseSession!: () => void, releaseOptions!: () => void;
      sessionGate = new Promise<void>(resolve => { releaseSession = resolve; });
      optionsGate = new Promise<void>(resolve => { releaseOptions = resolve; });
      try {
        const response = await realFetch(origin + "/schedule?month=" + month, {
          headers: { cookie }, signal: AbortSignal.timeout(10000),
        });
        const stream = response.body!.pipeThrough(new TextDecoderStream()).getReader();
        let html = "";
        async function until(marker: string) {
          while (!html.includes(marker)) {
            const { done, value } = await stream.read();
            assert.ok(!done, "missing " + marker);
            html += value;
          }
        }
        await until('aria-label="Loading Schedule"');
        assert.doesNotMatch(html, /Administrator|Viewing Context|Fixture/);
        releaseSession();
        await until("Administrator");
        assert.doesNotMatch(html, /Viewing Context/);
        releaseOptions();
        await until("Viewing Context");
        while (!(await stream.read()).done) { /* drain */ }
      } finally {
        releaseSession();
        releaseOptions();
      }

    }
    async function scopeStatus(value: string, status: number, expectedReads: number) {
      reads = 0;
      const res = await realFetch(origin + "/api/admin-scope", { headers: { cookie: value } });
      await res.text();
      assert.equal(res.status, status);
      assert.equal(reads, expectedReads);
    }
    const admin = tables.profiles.find(p => p.role === "admin")!;
    await scopeStatus(fixtureCookie("admin", 2), 401, 0);
    await scopeStatus(cookie + "invalid", 401, 0);
    await scopeStatus(cookie, 200, 3);
    if (rpc) {
      // Expect a server error, not a successful response with stale permissions
      // or a sign-in redirect that treats an outage as a deleted profile.
      failSession = true;
      await scopeStatus(cookie, 500, 1);
      failSession = false;
    }
    admin.role = "worker";
    await scopeStatus(cookie, 403, 1);
    tables.profiles = tables.profiles.filter(p => p !== admin);
    await scopeStatus(cookie, 401, 1);
    tables.profiles.push({ ...admin, role: "admin", id: "different-user-same-email" });
    await scopeStatus(cookie, 401, 1);
    console.log("Streaming, invalid cookie, role change, deleted and replaced profile checks passed.");
  } finally {
    console.info = log;
    http.close();
    database.close();
    await app.close();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
