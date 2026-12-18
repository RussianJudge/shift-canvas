# Website performance baseline, 2026-12-17

The website on getschwifty.app was serving `claude-visual-updates` at `3efa908` when checked. The local build is based on `mobile-app` at `2d275f5` plus Phase 0 instrumentation. These are different revisions. No live configuration or database changes were made.

## Local production build

Warm full-document GETs, Next 15.5.14 / Node 26.13.1, synthetic December 2026 roster. Four crews of 40, 20 competencies, 2,400 December assignments, 10,500 history rows. Each pair is p50 / p75 milliseconds. One discarded warm-up followed by 20 runs per route per scenario, 240 measured responses. Delay is added per mock read, not once per page. No real SQL runs.

| Page | Role | App calls / HTTP reads | Decoded bytes | Headers, 0 ms | Complete, 0 ms | Headers, +25 ms | Complete, +25 ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| My schedule | Worker | 21 / 21 | 220,063 | 7 / 8 | 25 / 27 | 60 / 61 | 128 / 130 |
| Team | Leader | 21 / 21 | 321,315 | 6 / 6 | 30 / 30 | 59 / 59 | 133 / 135 |
| Sub-schedule | Leader | 31 / 24 | 162,756 | 5 / 6 | 22 / 22 | 58 / 59 | 150 / 151 |
| Overtime | Worker | 26 / 26 | 766,657 | 5 / 5 | 40 / 41 | 58 / 58 | 223 / 224 |
| Mutuals | Worker | 16 / 16 | 69,620 | 4 / 4 | 7 / 8 | 57 / 57 | 192 / 192 |
| Metrics | Admin | 33 / 31 | 2,622,034 | 9 / 10 | 118 / 121 | 59 / 60 | 456 / 459 |

Counts include session, unread badge and, for admins, viewing options. Transport requests were checked against the receiving server for each sample. Next reused seven fetches on Sub-schedule and two on Metrics. The smaller loader-only Overtime fixture had 17 calls; 2,400 assignments need two extra pages here. Header times are not first paint. Decoded bytes include HTML and inline RSC data, not compressed transfer size, CSS, JS or images. These are not production latencies or iPhone numbers.

The increase in p75 response time with fixed latency is consistent with about four sequential waits on My schedule, seven on Mutuals and thirteen on Metrics. Optimizing individual query execution alone will not remove these waits.

## Repeat the baseline

Run in order, not concurrently with a dev server. The benchmark uses the same `.next` directory. Never deploy the fixture build; rebuild normally before using the real website locally.

```sh
npm run test:perf
npm run build:perf
npm run bench:pages
PERF_FIXTURE_DELAY_MS=25 npm run bench:pages
npm run bench:pages -- --preview
npm run build
```

The optional preview prints a loopback-only URL, substitutes an admin fixture, rejects non-GET requests and stops after ten minutes or Ctrl+C. It does not support edits. Use `PERF_RUNS=1` for a smoke test, `PERF_VERBOSE=1` for per-loader output. `npm test` includes deterministic loader budgets; it does not need sockets, Supabase or a Next build. The unit harness counts logical fetches grouped by dependency batch, not network timings. Update the harness and budgets when loaders change.

## Reading the measurements

- Both flags default off. For a real preview set `SCHWIFTY_PERF=1` at runtime and `NEXT_PUBLIC_SCHWIFTY_PERF=1` at build time. Use normal preview credentials and `npm run build`, not the fixture build. Remove flags and rebuild when done. No browser analytics collector is added.
- Server: filter logs for `workspace.loader`. Group by trace within a React render. `wallMs` is elapsed loader time including parsing and shaping. `sumFetchMs` adds time to response headers, including overlapping calls, and is not SQL time. Roster overlaps references. The HTTP counter uses Node's Undici request channel; verify support before interpreting zeros in other runtimes. Calls, rows, errors and offset/limit pages are logical per table. Rows are inferred from Content-Range; missing ranges count as unknown. HEAD counts have no body. Check errors even for completed loaders because the app can return fallback data.
- Browser: filter the console for `workspace.browser` or inspect `schwifty:` marks in the Performance panel. Preserve logs across document navigation. Marks approximate hydrated content after a paint opportunity, not exact first paint. Schedule waits for virtual rows or a genuine empty result. Metrics emits five sections plus first and last. Separate document, client and back/forward-cache visits. A hidden tab can defer animation frames. Compare within the same action, role, size bucket and viewport.
- Smoke-tested the local fixture in a desktop browser, including personal and team Schedule, client navigation through all five Metrics markers, collapsed navigation to Overtime and a 390 x 844 drawer navigation to Mutuals. A mobile-width desktop test is not Safari or installed-mode validation.

## Hosted measurements

Vercel settings showed Montreal (`yul1`, ca-central-1). The linked Supabase pooler is in `us-east-1`. Two identical, temporary Vercel previews ran a read-only probe against the same Supabase project. Placement was verified in the deployment and at runtime. One warm-up discarded per region, 20 measured requests per region, four serial lookups of a nonexistent profile ID per request. Values below are p50 / p75 in ms.

| Function region | One read (80 samples) | Four serial reads | Browser request total |
| --- | ---: | ---: | ---: |
| Montreal (yul1) | 73.7 / 99.3 | 296.0 / 339.7 | 403.9 / 457.5 |
| US East (iad1) | 37.1 / 45.0 | 136.8 / 191.4 | 248.1 / 368.0 |

US East saved 159 ms at the median on the four-read chain. These are tiny PostgREST reads, not actual page loads or SQL execution times. Do not add this difference to the simulated gains below. Both test deployments were removed. Test the full app in iad1 before changing production.

The Supabase Query Performance dashboard showed three frequent schedule assignment SELECT shapes with 59,609 / 27,645 / 17,201 calls and 25 / 30 / 35 ms mean execution times. The most frequent profile SELECT shown averaged 1 ms across 106,866 calls. Three mutual posting-date SELECTs averaged 1 ms each. These are cumulative project observations, not a controlled interval or specific deployment. The CLI login was invalid; the dashboard was viewed read-only.

Remaining before comparing a rollout:

1. Capture `docs/performance-database-snapshot.sql` twice around a fixed interval with approved SQL access. Match statement IDs, subtract calls, total time and buffer counters, and divide delta total by positive delta calls. Discard reset/evicted counters. Treat relation labels as hints. PostgREST can return a single JSON result row for many application rows. Do not reset statistics. Inspect representative SELECT plans with buffers on staging only.
2. Run at least 20 comparable samples per priority case on the same preview revision and seeded data. Separate cold visits, warm expanded/collapsed clicks, month/team switches, back/forward and installed iPhone vs Safari. Record p50/p75 tap-to-ready, first/last Metrics, long tasks, server wait, transferred bytes and failures. Use a larger sample for p95. Count missing ready events as failures rather than dropping them. Do not export raw network captures, cookies or user data.
3. Compare to the plan's targets. Keep production unchanged pending review. First candidates are session consolidation, a personal-only read path and avoiding serial history downloads.

## Phase 1 local comparison

Same fixture and sample counts as the baseline with `SCHWIFTY_SESSION_RPC=1`. Timings include simulated data, not hosted PostgreSQL. Each page now uses one session read instead of six. The other change is earlier streaming: the neutral fallback waits on neither session nor admin controls. Complete response still includes the controls.

| Page | Calls / HTTP reads | Decoded bytes | Complete, 0 ms | Headers, +25 ms | Complete, +25 ms | Previous p75, +25 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| My schedule | 16 / 16 | 201,041 | 24 / 26 | 3 / 4 | 101 / 102 | 130 |
| Team | 16 / 16 | 301,770 | 29 / 31 | 3 / 3 | 106 / 107 | 135 |
| Sub-schedule | 26 / 19 | 143,211 | 20 / 21 | 3 / 3 | 125 / 125 | 151 |
| Overtime | 21 / 21 | 758,406 | 39 / 41 | 3 / 3 | 197 / 199 | 224 |
| Mutuals | 11 / 11 | 75,126 | 8 / 8 | 2 / 3 | 166 / 167 | 192 |
| Metrics | 28 / 26 | 2,617,496 | 116 / 122 | 3 / 3 | 430 / 435 | 459 |

To repeat, add `SCHWIFTY_SESSION_RPC=1` to the two benchmark invocations above. After the timed runs, the benchmark holds back the session and admin options in turn, checks the streamed HTML, and simulates cookie tampering, a query outage (expected server error in logs), demotion and deletion. The legacy reader was also smoke-tested with the flag off.

Run the migration and permissions test in a disposable in-memory PostgreSQL instance, independent of the benchmark and live data:

```sh
test_dir=$(mktemp -d)
npm install --prefix "$test_dir" --ignore-scripts @electric-sql/pglite@0.6.3
NODE_PATH="$test_dir/node_modules" node --test tests/performance/workspace-session.cjs
```

### Rollout

1. Apply [the additive migration](../supabase/migrations/202612170001_workspace_session.sql) to staging first. Verify service-role-only execution and compare the same test accounts with the reader off and on in separate requests. Include linked/unlinked workers, changed shifts, unassigned staff, demotions, deleted profiles and all three admin scope levels.
2. Enable server-only `SCHWIFTY_SESSION_RPC=1` on Preview and redeploy. Verify scope changes and one session HTTP request per render. An invalid link or missing profile gives no session; an unavailable RPC fails closed with a server error, not a stale cookie or a sign-in redirect. The default reader remains unchanged while the flag is off.
3. Only enable in production after applying the migration there and verifying staging parity. To roll back remove the flag and redeploy; leave the additive function in place.

## Phase 2 local comparison

Same synthetic roster, production build, and session RPC as Phase 1. Each scenario uses one warm-up and 20 measured full documents per route. HTTP reads include session and shell. Times are p50 / p75 milliseconds to complete the response, not browser render time. These are decoded document sizes, not compressed network transfers.

| Page | HTTP reads before / after | Decoded bytes before / after | Complete, 0 ms | Complete, +25 ms per read | Phase 1 p75, +25 ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| My schedule | 16 / 8 | 201,041 / 65,349 | 10 / 11 | 62 / 64 | 102 |
| Team | 16 / 15 | 301,770 / 123,914 | 15 / 15 | 93 / 94 | 107 |
| Sub-schedule | 19 / 12 | 143,211 / 98,475 | 8 / 9 | 61 / 61 | 125 |

The loaders alone used 6 reads in one batch for My schedule, 13 in two batches for Team (including order), and 10 in one batch for Sub-schedule. My schedule read only the linked worker's 15 December assignments plus one November calendar boundary row, not the whole crew's 600 December assignments. Only display days go to the personal view. Team still reads scoped roster data to resolve visitors on the server; it sends only the selected crew and necessary visitors or partners to the grid. The full loan picker loads on demand.

The loopback checks cover both session readers, unauthorized/stale sub links, archived and empty sub-schedules, default shift selection, 2,400 populated All shifts cells, and four print sheets. The loader fixture covers shift ordering, legacy assignment metadata, projections, visitors, and a synthetic Shift 2 June 2-4 Post 13 completion case. Before rollout, verify the live Supabase relationship used by the personal projection query, timing on Vercel and iPhone, and interactive filters, virtualization, loan creation, draft recovery, autosave and failure handling in staging. No Phase 2 migration or environment variable is needed.

## Phase 3 local comparison

Before: `38a5aea` with Personnel and Profile added to the benchmark. After: Phase 3 default loaders. Same synthetic roster, `SCHWIFTY_SESSION_RPC=1`, 25 ms simulated delay per read, one discarded warm-up then 20 full-document GETs per page per build. Times are p50 / p75 milliseconds to complete the response. Page HTTP reads include session and shell; loader batches do not. No failed measured requests. These are not live SQL or tap-to-usable measurements.

| Page | Loader batches before / after | Page HTTP reads before / after | Decoded bytes before / after | Complete before | Complete after |
| --- | ---: | ---: | ---: | ---: | ---: |
| Mutuals (worker) | 5 / 3 | 11 / 11 | 75,126 / 75,126 | 179 / 181 | 114 / 117 |
| Personnel (leader) | 2 / 1 | 11 / 11 | 698,723 / 698,680 | 103 / 104 | 72 / 74 |
| Profile (worker) | 1 / 1 | 7 / 4 | 30,374 / 19,229 | 61 / 62 | 63 / 66 |

Profile avoids the roster and returns about 37% fewer bytes, but its response time did not improve in this run. A profile with no linked employee needs no profile-specific queries. The page benchmark also verifies the password form and compares the Mutuals page and year-switch API across a December/January posting and an empty year.

### Optional Mutuals reader

Default: no migration needed. Empty years need one batch, years without applications two, and a typical populated year three. Large result sets require extra batches to paginate and bound URL length. The synthetic stress case with 1,001 postings and 1,001 applications used 59 reads in 17 batches. The optional grouped reader avoids those ID lists. Its mocked loader uses five reads in one batch including roster and settings. The benchmark deliberately keeps this option off; measure the real SQL on staging before enabling it in production.

1. Run `NODE_PATH="$test_dir/node_modules" node --test tests/performance/mutual-year.cjs` using the disposable PGlite setup from Phase 1. This checks the actual SQL on synthetic data, including service-role permissions, organization boundaries, date ordering, multiple applications and more than 1,000 postings.
2. Apply [the optional migration](../supabase/migrations/202612170002_mutual_year.sql) to staging. Set server-only `SCHWIFTY_MUTUAL_YEAR_RPC=1` on Preview and redeploy. This flag is independent of the session reader. Unset it and redeploy to revert. There is no automatic second read on error.
3. Check both readers in separate requests on the same scoped accounts. Verify year changes, creating future postings, applying, approvals and cancellation, as well as the Profile shift and qualification joins, password flow and Personnel editing. Check Vercel and iPhone timing separately; the local benchmark uses no real accounts or writes.

## Phase 4 local comparison

Worker Overtime, same synthetic four-crew fixture and session RPC, production build, one warm-up then 20 full documents per run, 25 ms simulated delay per database request. Batches exclude session and shell. Page HTTP reads include them. Response times are p50 / p75 milliseconds, not iPhone tap-to-usable time or live SQL latency.

| Version | Loader batches | Page HTTP reads | Decoded bytes | Complete |
| --- | ---: | ---: | ---: | ---: |
| Phase 3 (`c56cd56`) | 5 | 21 | 758,406 | 187 / 187 |
| Phase 4 default | 2 | 20 | 501,804 | 106 / 107 |
| Phase 4 optional month RPC | 2 | 18 | 501,804 | 107 / 108 |

The default path overlaps month discovery with roster reads, then partitions the scoped employee list into at most three concurrent assignment reads at a time. The fixture has 2,400 in-month and 480 boundary rows. Dense partitions still paginate and larger rosters require additional groups. The browser gets the assignment fields needed for coverage, swaps and conflict checks, not arbitrary main-grid notes. The fixture had no future claims, so removing that read saved almost no bytes here. My Claims now reads one employee only when opened (one read for workers, plus a scoped roster check for managers).

The separate coverage test compares every segment against the original scan: 2,640 rows read once plus 1,200 keyed counts instead of 3,168,000 row inspections. `npm run test:perf` exercises real loaders and server actions with isolated transport. The component test stubs action results and router refresh. Refresh remains explicit: successful actions revalidate affected paths but return no updated board, and a timeout can have an unknown outcome. The modal independently reads fresh claims after mutations.

### Optional Overtime reader

1. The default path needs no migration. To exercise the additional tests, use the disposable directory from Phase 1:

   ```sh
   npm install --prefix "$test_dir" --ignore-scripts jsdom@26.1.0
   NODE_PATH="$test_dir/node_modules" node --test tests/performance/overtime-months.cjs
   NODE_PATH="$test_dir/node_modules" node --import tsx --test tests/performance/overtime-panel.cjs
   ```

2. Apply [the month lookup migration](../supabase/migrations/202612170003_overtime_months.sql) to staging before enabling server-only `SCHWIFTY_OVERTIME_MONTHS_RPC=1` on Preview. Redeploy. This trades three paginated picker reads for one distinct month array. The local benchmark simulates the RPC response; PGlite tests its actual SQL and permissions. Verify results and timing with real scoped data before production. Unset the flag and redeploy to roll back.
3. Hosted/device checks still needed: test month and filter retention, claim and release from both surfaces, actual Schedule updates, cancellation notices, and two people attempting the last available slot. The concurrent action fixture covers two available slots, not database isolation. This change does not make assignment and claim writes transactional.

## Phase 5 local comparison

Admin Metrics, December 2026, 160 employees and 10,500 main assignment rows. Next production builds, session RPC on, 25 ms per simulated database request, one warm-up then 20 full documents. Loader counts exclude the shell. Page reads include it. Complete is p50 / p75 in ms. These measure loopback document completion, not browser hydration, iPhone or Vercel performance.

| Version | Loader reads / batches | Page HTTP reads | Decoded bytes | Complete |
| --- | ---: | ---: | ---: | ---: |
| Before (e20d590) | 24 / 11 | 26 | 2,617,496 | 460 / 464 |
| Phase 5 default | 21 / 3 | 25 | 131,983 | 145 / 146 |
| Phase 5 optional grouped RPC | 7 / 1 | 11 | 131,897 | 84 / 85 |

The page sends section summaries instead of histories. One roster supplies qualification counts and reporting options. Two disjoint ranges supply history. Blocking older history in the fixture still allows Competencies and Fatigue to stream. The compatibility reader uses counted, ordered main pages in batches of up to four per range. Dense sub/claim and roster tables still page. The RPC uses date offsets grouped by identical worker, team and post data; it does not implement a second copy of business rules. Both paths still scale with the number of underlying events on the server.

All windows end on the last day of the month. Preserve the Jan 1 lower bound for saved work, even when the nominal window extends earlier. Fatigue still uses rotation defaults before that boundary. Both worked-team incurred counts and home-team people totals are computed. The card headline still matches the personnel modal; posts and fragility follow the team worked. Settings apply before ranking. Changing a window is local. Closing changed settings may trigger one shared summary read. Opening a list or Shift Transfer reads current authorized data, not cached histories.

The pre-change and new rules were compared directly on 10,500 synthetic assignments with 457 claims, time codes and mutual markers, across four windows and two filter sets. Event keys, employee lists, rankings, fatigue and code totals matched. Small January, leap-day and year-end references are in `tests/metrics.test.ts`. The page harness uses simulated transport and checks both readers. Simulated failures of the session reader produce an expected error log in the benchmark.

### Optional Metrics reader

1. The default path needs no migration. With the same disposable PGlite and jsdom dependencies as Phase 4:

   ```sh
   NODE_PATH="$test_dir/node_modules" node --test tests/performance/metrics-range.cjs
   NODE_PATH="$test_dir/node_modules" node --import tsx --test tests/performance/metrics-panel.cjs
   npm run build:perf
   SCHWIFTY_SESSION_RPC=1 PERF_FIXTURE_DELAY_MS=25 npm run bench:pages
   SCHWIFTY_SESSION_RPC=1 SCHWIFTY_METRICS_RPC=1 PERF_FIXTURE_DELAY_MS=25 npm run bench:pages
   npm run build
   ```

2. The isolated SQL test compared one unpaged main query (lower bound) with both grouped ranges including empty sub/claim tables. First / repeat execution was 8.2 / 6.5 ms vs 15.5 / 11.6 ms, with 1,478,491 vs 43,142 JSON bytes. This is PGlite, not a cold production disk or a live query plan. Verify SQL duration, memory and result size on busy scoped data before enabling.
3. Apply [the additive migration](../supabase/migrations/202612170004_metrics_range.sql) to staging. Enable server-only `SCHWIFTY_METRICS_RPC=1` in Vercel Preview and redeploy. Compare both paths for leader, scoped and company-wide admin, multiple windows, projections, transfers, and modal totals. Check first/last hydrated markers and tap-to-ready on desktop and iPhone before production. Unset the flag and redeploy to roll back. Reader errors show Retry instead of zero counts or a second automatic fetch.
