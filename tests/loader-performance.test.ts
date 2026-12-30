import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

function runFixture(script: string) {
  // Isolate server-only imports, fake credentials and the fetch stub from other tests.
  return execFileSync(process.execPath, ["--conditions=react-server", "--import", "tsx", "tests/performance/" + script], {
    encoding: "utf8",
    env: {
      ...process.env, NODE_PATH: resolve("node_modules/next/dist/compiled"),
      NEXT_PUBLIC_SUPABASE_URL: "https://fixture.invalid", SUPABASE_SERVICE_ROLE_KEY: "fixture",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "fixture", SCHWIFTY_PERF: "1", SCHWIFTY_MUTUAL_YEAR_RPC: "0",
      SCHWIFTY_OVERTIME_MONTHS_RPC: "0", SCHWIFTY_METRICS_RPC: "0",
    },
  });
}

test("workspace loader read budgets and scoped data", () => {
  const output = runFixture("loaders.ts");
  assert.match(output, /baseline passed/);
  console.log(output.trim());
});

test("invitation-only signup: email proof, resend, reservation and role boundaries", () => {
  assert.match(runFixture("invitation-only.cjs"), /invitation checks passed/);
});

test("Personnel removal and separate admin-only login deletion fail closed", () => {
  assert.match(runFixture("offboarding.cjs"), /offboarding actions passed/);
});

test("overtime claim, release, cancellation, notifications and stale claim cleanup", () => {
  assert.match(runFixture("overtime-actions.cjs"), /overtime actions passed/);
});

test("mobile overtime: signed-in access, eligibility, confirmation, ownership, claim and release", () => {
  assert.match(runFixture("mobile-overtime.cjs"), /mobile overtime passed/);
});

test("mobile schedule: team picker scope, roster ordering and selected week read window", () => {
  assert.match(runFixture("mobile-schedule.cjs"), /mobile schedule passed/);
});

test("mobile mutuals: self-service posting, offers, ownership, approvals and schedule effects", () => {
  assert.match(runFixture("mobile-mutuals.cjs"), /mobile mutuals passed/);
});

test("mobile notifications: scoped inbox, badges, lifecycle changes and email preferences", () => {
  assert.match(runFixture("mobile-notifications.cjs"), /mobile notifications passed/);
});

test("mobile push: session registration, private payloads, delivery tickets, retries and invalid tokens", () => {
  assert.match(runFixture("mobile-push.cjs"), /mobile push passed/);
});
