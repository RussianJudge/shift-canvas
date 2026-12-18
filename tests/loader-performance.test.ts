import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

test("workspace loader read budgets and scoped data", () => {
  // Isolate server-only imports, fake credentials and the fetch stub from other tests.
  const output = execFileSync(process.execPath, ["--conditions=react-server", "--import", "tsx", "tests/performance/loaders.ts"], {
    encoding: "utf8",
    env: {
      ...process.env, NODE_PATH: resolve("node_modules/next/dist/compiled"),
      NEXT_PUBLIC_SUPABASE_URL: "https://fixture.invalid", SUPABASE_SERVICE_ROLE_KEY: "fixture",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "fixture", SCHWIFTY_PERF: "1", SCHWIFTY_MUTUAL_YEAR_RPC: "0",
    },
  });
  assert.match(output, /baseline passed/);
  console.log(output.trim());
});
