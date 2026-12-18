# Schwifty website performance implementation plan

**Starting point:** `mobile-app` at `2d275f5`. Confirm the commit serving the website before collecting production numbers. Some website paths differ from `main`. This plan is for the Next.js website, including iPhone Safari and installed web app mode, not a rewrite of the native app.

**Goal:** Reduce the time from a tap to usable content. Cut sequential server waits first, then the number of rows sent to the browser and the work needed to render them. Keep authorization, reporting definitions, schedule editing, and mobile navigation reliable.

**Release strategy:** Each numbered phase can ship independently after its checks pass. Use separate PRs for database functions, their consumers, and navigation changes. No big-bang snapshot replacement. Start phases 2 and 3 after the baseline; they do not depend on the session migration. If database access is unavailable, proceed with those code-only improvements first.

## 0. Baseline and measurement

The review ran actual loader functions with simulated Supabase responses. Counts below are logical reads before framework deduplication, excluding auth and shell. A batch is a set of reads that can overlap; the next batch waits. Counts vary with data, role, and pagination. These are not production SQL timings.

| Path | Review baseline | First acceptance target |
| --- | --- | --- |
| Linked session | Typically 6 reads / 2 batches | 1 scoped lookup / 1 batch |
| Admin controls | 2 reads / 1 blocking batch | No blocking batch for controls |
| My schedule | 14 reads / 2 batches | At most 6 reads on a normal month; no other workers' cells |
| Team schedule | 14 reads / 2 batches | At most 2 batches on the same fixture; smaller client payload |
| Sub-schedule | 24 reads / 3 batches | Only the sub-schedule loader, about 10 reads / 1 batch |
| Mutuals with applications | 9 reads / 5 batches | 3 batches in TypeScript, then 1 if SQL consolidation is warranted |
| Overtime | 17 reads / 3 batches | No future-claims read for the closed modal; at most 2 batches for a known month |
| Metrics, 10,500 main assignment rows | 24 reads / 11 batches | No serial year-to-date pagination on initial render; bounded summary responses |
| Personnel | 9 reads / 2 batches | 1 batch |
| My Profile | 5 reads / 1 batch | No full roster or unrelated qualifications |

### Instrumentation PR

2026-12-17: [Local baseline and operating instructions](../../website-performance-baseline.md). Measured 240 local fixture documents, checked browser markers, and inspected hosting settings and cumulative dashboard stats. Hosted preview/device sampling and interval SQL/staging plans are still open.

- [x] Add request-local timing helpers around `lib/auth.ts`, `components/workspace-shell-frame.tsx`, and the loaders in `lib/data.ts`. Measure elapsed time for session, admin options, roster, assignments, projections, history, and response shaping. Count actual Supabase HTTP calls, pages and returned rows by operation. Record wall time separately from summed concurrent durations. Do not alter fetch caching or consume response bodies twice.
- [x] Add a small client performance marker at navigation start, shell visible, and first usable data for each route. For Schedule use the correct month and worker rows, not an empty grid. For Metrics measure first card and last section independently. Capture full document and client navigation separately. Record navigation mode, route, role, deployment and anonymous size bucket; never record cookies, tokens, names, raw query URLs, employee IDs, notes or assignments.
- [ ] Collect production-build previews on the same commit, region and seeded data. Test worker, leader and admin; desktop expanded/collapsed, iPhone Safari and installed mode. Include cold entry, warm sidebar click, month switch, team switch and back/forward. Use at least 20 repeat runs per priority case for comparison; track p50 and p75. Use a larger production sample for p95 and error rates. Separate server wait, download bytes, hydration/long tasks and navigation failures. Compare like-for-like network and cache states.
- [ ] Restore approved read-only access to Supabase performance statistics or use the dashboard SQL editor. The review CLI login failed. Verify the actual Vercel function and database regions. Collect normalized query counts, mean/total execution time, rows and buffer reads for a defined interval without logging SQL parameters. Compare with application-side request durations. Inspect representative SELECT plans using EXPLAIN (ANALYZE, BUFFERS) on a safe staging copy. Verify migrations and index usage before proposing any new indexes.
- [x] Retain the simulated loader test as a repeatable test harness with synthetic input: linked and unassigned workers, multiple business areas, 40 people x 15 assignments, four crews with 20 competencies, a year with at least 10,500 rows, and pages of exactly 1,000 and 1,001 rows. Count fetches and dependency batches, not elapsed milliseconds, in CI.

**Proposed release targets, not forecasts:** at least 30% lower p75 tap-to-usable time for My schedule and 20% for Overtime, Mutuals and populated Metrics vs. matched baselines. No reproducible navigation hang, unauthorized data, lost edits, or stale claim status. Investigate any other route's p75 regression above 10% before expanding rollout. Do not trade faster skeletons for slower actual content. Revisit latency targets with measured baselines.

## 1. Session and workspace shell

2026-12-17: Implemented on `mobile-app`, with [local results, US East comparison and rollout steps](../../website-performance-baseline.md#phase-1-local-comparison). The session reader is opt-in. Live migration, staging parity, and deployment are pending. In RPC mode a failed lookup returns a server error instead of trusting stale cookie permissions.

**Files:** `lib/auth.ts`, `lib/session-schedule.ts`, `components/workspace-shell-frame.tsx`, `components/workspace-shell.tsx`, route loading components, new Supabase migration.

- [x] Introduce a read-only `get_workspace_session_v1` SQL function. Use the verified signed session identity, never a browser-supplied profile selector. Join profile, linked employee, resolved schedule, company, site and business area in one round trip. Return exactly the fields used to construct AppSession. Preserve profile-only accounts, linked employees with null shifts, employee shift precedence, deleted profiles and admin viewing context. Retain per-request React cache and all role checks; never cache authorization across requests.
- [x] Use service-role-only execution for all new RPCs in this plan. Use invoker permissions and schema-qualified relations, revoke execution from PUBLIC, anon and authenticated, and grant only the backend role. Derive scope from the verified session on the server. Enforce company/site/business-area constraints in SQL including joined records. Check broad admin scope, selected site only, and selected site plus business area separately. Add direct permission and cross-tenant tests. Never expose the service key to clients.
- [ ] Deploy the additive migration before enabling the new reader. Compare old/new results in staging for all roles, profile changes, mismatched shift IDs, no employee and missing profile. Preserve the existing session error contract, distinguish a missing profile from a query failure, and never widen permissions on fallback. Do not run both readers on regular requests.
- [x] Make `app/{schedule,overtime,metrics}/loading.tsx` presentational, with a neutral shell that shows no protected data or role-specific controls. Add a matching Mutuals fallback. Keep the actual page authenticated. Stream the admin selector independently using a server component slot or a promise consumed under its own boundary. Keep active scope available to scoped queries immediately; only the option list is deferred. Preserve existing nonblocking unread counts.

**Gate:** One session read per authenticated render, no database dependency in the fallback, same effective permissions, correct scope after a change and no repeated client admin-scope request. Roll back by selecting the previous reader, not by disabling authorization.

## 2. Schedule: choose the data path before querying

**Files:** `app/schedule/page.tsx`, `lib/data.ts`, `lib/schedule-context.ts`, `lib/schedule-scope.ts`, `lib/personal-schedule.ts`, `components/personal-schedule-view.tsx`, `components/monthly-scheduler.tsx`.

- [x] Resolve month, authenticated viewer, scope preference and raw context before starting a board query. Dispatch to exactly one of personal, sub, all or main. Preserve URL and cookie precedence, home shift and existing fallback behavior. Validate all context IDs against scoped data; parsing a URL does not grant access.
- [x] **Personal:** Introduce `getPersonalScheduleView(month, session)`. Filter by the verified employee at the database, including own assignments on other crews and sub-schedule projections. Load only the labels, time codes and schedule metadata needed to interpret them. Reuse existing projection precedence and notes. Return only the viewer's rows or display days. Skip order, other workers, employee qualification lists, full claims, set locks and builder data. Handle no employee or no home crew explicitly; never fall back to another worker's schedule.
- [x] **Sub-schedules:** For an authorized `sub:` request use `getSubSchedulesSnapshot` directly and use its scoped lists for the context selector. Validate the requested sub ID against that list. Preserve an empty first workspace and archived handling. Reject worker access before any sub-builder read. For invalid/deleted IDs use the existing safe fallback. Do not fetch the main board or its order on a valid sub request.
- [x] **Team:** Keep the existing visible month plus worked-set boundary dates and extended completed-set lookup. Restrict employee order to the resolved crew. Return selector summaries, selected crew rows, required visiting workers, active cells, projections, claim/lock indexes and reference data used by the grid. Keep valid borrowed overtime, mutual and temporary loan workers even when home crew differs. Do not simply restrict coverage to home employees. Remove duplicate raw/index representations only after auditing all editing consumers. Fetch cross-team loan choices and other tool-only data on open if profiling shows material savings.
- [x] **All and print:** Retain the explicit all-shifts read-only path. Preserve the print and scheduler API contracts and native mobile date windows. Parallelize the independent print snapshot and order reads. Do not couple native crew resolution to the web selector.
2026-12-17: [Phase 2 local results](../../website-performance-baseline.md#phase-2-local-comparison). The fixture checks data paths, schedule fallback, projection and completion behavior, all four crews and print. Hosted timing and interactive device checks remain open.

**Gate:** The 40-person fixture sends 15 personal assignment rows instead of 600, with equivalent worker output. Verify day/night, off-day, away overtime, loans, mutual coverage, projected sub-schedules, cross-month completion, Shift 2 June 2-4 Post 13, shared ordering, filters, virtualization, print, draft recovery, five-second autosave and failure guards. Revert each view independently if data parity fails.

## 3. Remove independent waits on smaller pages and Mutuals

- [x] In `lib/data.ts`, start the Personnel sub-schedule and sub-competency reads with the first batch. Remove unused employee-ID preparation. On Profile query only the linked employee, their shift and qualifications. Preserve unlinked accounts and password changes. Leave inexpensive single-batch pages alone unless the measurements justify more changes.
- [x] In `getMutualsSnapshot`, start the scoped roster, settings and year-based posting-ID discovery together. Stage two loads postings, applications and all dates of matched postings concurrently. Stage three fetches application dates only for matching applications. Skip dependent reads for empty results. Use the same loader for initial render and `app/api/mutuals/route.ts`.
- [x] Preserve every date for a posting spanning December/January. Avoid truncating at the API row cap: prefer a scoped distinct-ID SQL query or paginate and deduplicate. For large scopes or if the target still fails, add a scoped `get_mutual_year_v1` function returning matched postings with grouped dates and applications in one read, parallel with settings/roster. Aggregate each child relation separately to prevent multiplying rows. Avoid very large ID lists in URLs.

[Phase 3 local results](../../website-performance-baseline.md#phase-3-local-comparison). Default loaders work without a migration. The optional grouped Mutuals reader passed isolated PostgreSQL tests, but has not been deployed. Live relationship, interaction and hosted timing checks remain open.

**Gate:** Compare empty, open, applied, accepted, approved and cancelled postings; multiple applicants; cross-year swaps and future-year creation. Verify permissions, settings, application status and year changes via both entry points.

## 4. Overtime: remove work from the first board render

Implemented on `mobile-app`. [Local results and rollout](../../website-performance-baseline.md#phase-4-local-comparison). No migration required by default. Server and component fixtures passed; staging, last-slot contention and device checks remain open.

**Files:** `app/overtime/page.tsx`, `components/overtime-panel.tsx`, `lib/data.ts`, `lib/overtime-shortfalls.ts`, `lib/overtime-eligibility.ts`, `app/actions.ts`.

- [x] Remove future claims from the initial board contract. Load them when My Claims opens via an authenticated, read-only server action. Require the session employee for workers, validate Claim As permission and scope for other roles, and filter the query to that one employee. Use the Edmonton business date and current future-only rule. Ignore late responses when switching identity or closing. Provide loading, empty and retry states. Refresh the open list after claim/release without losing month or filters.
- [x] Replace three row-list reads for the picker with a distinct, scoped month lookup across completed sets, claims and manual postings. Preserve worker availability, fallback month, and the 13 posting months for managers. When a month is guaranteed valid, start its board in parallel with discovery. Otherwise start the month-independent roster/reference reads while resolving the picker, then issue one assignment batch for the validated month. Do not speculatively build two boards.
- [x] Build assignment counts once keyed by schedule, date and target type/ID. Use the counts inside `buildCompletedSetCoverage` instead of reducing the assignment array for every date and competency. Keep this separate from the existing swap coverage index, which maps claimed to covered posts. Group claims by target and date, and index main/sub conflicts by employee and date. Share pure helpers with server validation and notifications. Verify equality against the previous implementation before deleting it.
- [x] Keep the current month plus worked-set buffer. Separate employee-independent coverage from Claim As, filtering and modal state. Only compute the eligibility list or calendar model when that tool opens. Trace revalidation and explicit refresh after mutations; remove a refresh only if returned data or the existing revalidation demonstrably updates the board, My Claims and affected Schedule reads. Never relax server-side claim validation.

**Gate:** On the four-crew fixture replace 3,168,000 assignment inspections in the coverage calculation with one scan of 2,640 assignments and 1,200 keyed counts. Test manual/auto, multiple slots, swaps, mutual conflicts, prior-night confirmation, time codes, simultaneous claims, release from both places, delete, cancellation notices and stale-claim cleanup. Exercise error recovery and rapid identity changes.

## 5. Metrics: replace full history with section summaries

Implemented on `mobile-app`. [Local measurements and activation steps](../../website-performance-baseline.md#phase-5-local-comparison). The grouped SQL reader is optional. Hosted parity, deployment and real device checks are still pending.

**Files:** `app/metrics/page.tsx`, `components/metrics-streamed-sections.tsx`, `components/metrics-panel.tsx`, `lib/data.ts`, new shared metrics rules, tests and additive SQL migration(s).

- [x] Extract pure calculations and date-window definitions from the client into testable shared modules. Freeze representative outputs as the parity reference. The current loader starts on January 1 even for rolling windows and the 30-day fatigue lookback. Keep the performance comparison on identical ranges. Put any correction to cross-year totals in a separate reviewed change with expected before/after numbers, not a silent change to reporting.
- [x] Keep one roster/qualification summary for Competencies, measured independently from history. Read only the selected month plus the previous 30 days for fatigue, subject to the approved date behavior. Produce compact per-worker daily work/off flags on the server. Preserve rotation defaults, overtime, mutual exposure, projected sub work and off-code overrides. Compute streaks once per worker rather than sending raw history.
- [x] Build one canonical, scoped overtime event definition for incurred overtime and fragility. Preserve manual off-day work, claim deduplication, claimed vs covered post, team transfers, mutual exclusions, working codes and sub-schedule projection rules. Compare event keys and counts before porting calculation steps to SQL. If a rule cannot be reproduced safely in SQL, retain the shared server-side calculation with narrow input rows until parity is established.
- [x] Return grouped summaries for the four windows (30d, 90d, 365d, YTD) anchored to selected month end. Share a single overtime/fragility aggregation per scope and anchor; include date-weighted totals and most recent claim for fragility. Group incurred totals and competencies by team worked, personnel by home team, and time-code counts by team and code. Include enough dimensions to apply settings before ranking top-three results. Avoid one SQL call per card, worker or window.
- [x] Keep each section under its own Suspense boundary. Send compact totals and filter options, not `StoredAssignment[]` history. Load large employee drill-downs and Shift Transfer inputs on open with the selected filters and current authorization. Preserve responsive window toggles, drill-down counts, transfer eligibility, and loading/error recovery without blocking unrelated cards.

**Gate:** Compare all cards, modal totals, rankings and filters for January, leap day, year end and a 10,500+ row fixture. Compare cold and warm SQL time and response bytes. A single large slow SQL query does not count as a win. Verify Competencies renders when history is delayed.

## 6. Reference reuse and navigation

- [ ] Start with per-render reuse of identical scoped reference reads using primitive keys. Do not merge active-only roster reads with historical employee lookups. Only add cross-request caching when measured savings justify it. Limit it initially to stable display metadata such as labels, never session, employee eligibility, assignments, qualifications used for validation, live claims or permission decisions.
- [ ] Include company, role, effective site/business area and relevant parameters in every cache key. Invalidate after successful metadata writes across affected scopes, including broad admin views. Set a short expiry as a backstop, bypass cached display data in actions and test edits from a second account. Skip shared caching if all writers cannot be covered.
- [ ] In `components/workspace-shell.tsx`, use one navigation policy for both link prefetch and click. First disable Next prefetch for hard-navigation destinations: Schedule, collapsed sidebar, mobile. Retain the existing full-document fallback, immediate drawer close, autosave guard and modified-click behavior. Measure network traffic before changing routing.
- [ ] Trial client navigation behind a separate switch: expanded desktop Schedule first, then collapsed desktop, then mobile only after real-device testing. Test month/team controls, scope changes, back/forward, deep links, selected filters, print return, auth expiry, scroll restoration and pending drafts. Change one path at a time. Avoid duplicate scoped/unscoped requests and refresh loops. Keep document navigation anywhere reliability or speed is worse; do not re-enable touch prefetch.

## Release checklist

- [ ] Each PR records commit, fixture, role, device, network, before/after batches, rows, payload bytes, p75 time to usable data, and error counts. Track query execution and total server fetch time separately. Run `npm test`, `npm run build`, and `git diff --check`. Run staging RPC permission/parity tests separately from mocked unit tests.
- [ ] Run the same regression sequence on desktop and iPhone: login, My schedule, Team, edit and leave during autosave, change month, Overtime claim/release, Mutuals year switch, Metrics toggles, back to Schedule. Include collapsed navigation, installed mode, slow responses and offline/retry. Use test accounts and staging data for writes.
- [ ] Roll out by preview then internal cohort, then wider release after comparing equivalent traffic. Use independent server-side switches for session RPC, optimized view loaders, summary reads and navigation trials. Do not issue dual reads on normal production traffic.
- [ ] Roll back the affected reader or navigation path immediately on permission mismatch, missing assignments, inconsistent claims, lost drafts, incorrect totals or repeatable hangs. Leave additive functions in place until the old deployment is retired. Remove temporary switches and superseded readers only after a full validation cycle. Do not remove unrelated print, API or mobile loaders.
