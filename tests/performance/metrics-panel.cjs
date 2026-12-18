// Run with node --import tsx --test and disposable jsdom (see performance notes).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const React = require("react");
const { act } = React;

test("Metrics windows, delayed lists, retry, settings and transfer eligibility", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "https://fixture.invalid" });
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, React, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = require("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(() => root.unmount());
    window.close();
  });

  function stub(name, exports) {
    const id = require.resolve(name);
    const original = require.cache[id];
    require.cache[id] = { id, filename: id, loaded: true, exports };
    t.after(() => { if (original) require.cache[id] = original; else delete require.cache[id]; });
  }
  const { metricsFixture } = require("../metrics-fixture.ts");
  const snapshot = metricsFixture();
  const { month, assignments, overtimeClaims: claims } = snapshot;
  const rules = require("../../lib/metrics-summary.ts");
  const { ALL_METRICS } = require("../../lib/metrics.ts");
  const history = { assignments, claims };
  const options = rules.metricOptions(snapshot);
  const qualifications = rules.getQualifications(snapshot);
  const summary = rules.overtimeSummary(snapshot, history);
  const requests = [];
  const later = kind => new Promise((resolve, reject) => requests.push({ kind, resolve, reject }));
  stub("next/navigation", { useRouter: () => ({}) });
  stub("../../components/workspace-performance.tsx", { WorkspaceMilestone: () => null });
  stub("../../app/metrics/actions.ts", {
    loadTransferRoster: () => later("transfer"),
    loadQualifiedPeople: () => later("qualified"),
    loadFilteredOvertime: (date, filters) => {
      assert.equal(date, month);
      assert.deepEqual(filters.competencies, ["b", "c", "d"]);
      return later("filtered");
    },
    loadOvertimePeople: (date, filters, win, team) => {
      assert.equal(date, month);
      assert.equal(team, "home");
      assert.equal(win, "90d");
      assert.deepEqual(filters, ALL_METRICS);
      return later("overtime");
    },
  });
  const ui = require("../../components/metrics-streamed-sections.tsx");
  const h = React.createElement;
  await act(() => root.render(h(ui.MetricsPageFrame, { month },
    h(ui.MetricsCompetenciesSection, { snapshot: options, teams: qualifications }),
    h(ui.MetricsOvertimeSection, { snapshot: options, summary }),
    h(ui.MetricsFragilitySection, { snapshot: options, summary }),
    h(ui.MetricsTimeCodeSection, { snapshot: options, summary: rules.timeCodeSummary(snapshot, history) }),
  )));
  const all = selector => [...document.querySelectorAll(selector)];
  const click = async node => {
    assert.ok(node && !node.disabled);
    await act(async () => node.click());
  };
  const button = name => all("button").find(node => node.textContent.trim() === name);
  for (const toggle of all(".metrics-window-toggle")) {
    for (const option of toggle.querySelectorAll("button")) {
      await click(option);
      assert.ok(option.classList.contains("ghost-button--active"));
    }
  }
  await click(button("90D"));
  const code = document.querySelector(".metrics-field-inline select");
  await act(() => {
    code.value = "work";
    code.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  assert.match(all(".metrics-section").at(-1).textContent, /Bob/);
  assert.equal(requests.length, 0);
  await click(all(".metrics-bar-row")[0]);
  await click(button("Close"));
  await click(all(".metrics-bar-row")[1]);
  await act(async () => requests[1].resolve(rules.getQualifiedPeople(snapshot, "home", "b")));
  await act(async () => requests[0].resolve(rules.getQualifiedPeople(snapshot, "home", "a")));
  assert.equal(all(".metrics-competency-modal__row").length, 1);
  await click(button("Close"));
  await click(all(".metrics-card--interactive")[0]);
  await act(async () => requests[2].reject(new Error("offline")));
  await click(button("Retry"));
  const people = rules.overtimeTeams(snapshot, history, "2024-10-03", "2024-12-31", ALL_METRICS)[0].allOvertimePeople;
  await act(async () => requests[3].resolve(people));
  assert.equal(all(".metrics-overtime-modal__row").length, 4);
  await click(button("Close"));
  await click(document.querySelector(".metrics-settings-button"));
  await click(all(".metrics-settings-modal__options")[1].querySelector("button"));
  assert.equal(requests.length, 4);
  await click(button("Close"));
  const filtered = rules.overtimeSummary(snapshot, history, { teams: null, competencies: ["b", "c", "d"] });
  await act(async () => requests[4].resolve(filtered));
  assert.match(all(".metrics-card--interactive")[0].textContent, /5 overtime shifts/);
  await click(button("Shift Transfer"));
  assert.equal(button("Calculate shift transfer").disabled, true);
  await act(async () => requests[5].resolve(snapshot));
  const posts = all(".metrics-transfer-competency-option");
  assert.equal(posts.length, 4);
  await click(posts[0]);
  await click(posts[1]);
  await click(button("Calculate shift transfer"));
  assert.match(document.querySelector(".metrics-transfer-results").textContent, /Amy/);
  assert.deepEqual(requests.map(r => r.kind), ["qualified", "qualified", "overtime", "overtime", "filtered", "transfer"]);
});
