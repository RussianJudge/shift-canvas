// Run with node --import tsx --test and disposable jsdom, as for metrics-panel.cjs.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const React = require("react");
const { act, createElement } = React;

test("Admin drafts and personnel view switching", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "https://fixture.invalid" });
  Object.assign(globalThis, {
    window, document: window.document, HTMLElement: window.HTMLElement, FormData: window.FormData,
    React, IS_REACT_ACT_ENVIRONMENT: true,
  });
  const root = require("react-dom/client").createRoot(document.getElementById("root"));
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
  const health = Promise.withResolvers();
  stub("next/navigation", { useRouter: () => ({}) });
  stub("../../app/actions.ts", {});
  stub("../../app/auth-actions.ts", {});
  stub("../../app/personnel/account-health-actions.ts", { loadAccountHealth: () => health.promise });
  stub("next/dynamic", () => require("../../components/account-health.tsx").default);
  stub("../../components/workspace-performance.tsx", { WorkspaceMilestone: () => null });
  const snapshot = require("../metrics-fixture.ts").metricsFixture();
  const panel = (component, props) => act(async () => root.render(createElement(component, { snapshot, ...props })));
  const find = selector => document.querySelector(selector);
  const dialog = () => find('[role="dialog"]');
  const button = (name, scope = document) =>
    [...scope.querySelectorAll("button")].find(node => node.textContent.trim() === name);
  const click = async (name, scope) => {
    const node = button(name, scope);
    assert.ok(node && !node.disabled, name);
    await act(async () => node.click());
  };
  for (const [component, name, fields, expected] of [
    [require("../../components/schedules-panel.tsx").SchedulesPanel, "Add shift", { name: "Shift 7" }, "Shift 7"],
    [require("../../components/competencies-panel.tsx").CompetenciesPanel, "Add competency",
      { code: "X", label: "Example" }, "X"],
    [require("../../components/time-codes-panel.tsx").TimeCodesPanel, "Add time code",
      { code: "vac", label: "Vacation", workStatus: "off" }, "VAC"],
  ]) {
    await panel(component);
    await click(name);
    await click("Cancel", dialog());
    assert.ok(button("Save").disabled);
    await click(name);
    await click(name, dialog());
    assert.ok(dialog(), "required fields prevent empty drafts");
    for (const [key, value] of Object.entries(fields)) dialog().querySelector(`[name="${key}"]`).value = value;
    await click(name, dialog());
    assert.equal(dialog(), null);
    assert.equal(find(".table-row--dirty input").value, expected);
    assert.ok(!button("Save").disabled);
    await click("Remove", find(".table-row--dirty"));
    await click("Cancel", dialog());
    await click("Revert");
    assert.ok(!find(".table-row--dirty"));
    if (name === "Add shift") {
      await click("Remove");
      assert.match(dialog().textContent, /Move 4 employees/);
      assert.ok(!button("Remove shift", dialog()));
      await click("Close", dialog());
    }
  }
  await panel(require("../../components/personnel-panel.tsx").PersonnelPanel, { viewer: { role: "admin" }, accounts: [] });
  const search = find('[placeholder="Search employees"]');
  await click("Account health");
  assert.ok(search.closest("[hidden]"));
  assert.ok(find(".account-health"));
  await click("Directory");
  await act(async () => health.resolve({ ok: false, message: "Late response" }));
  assert.ok(search.isConnected && !search.closest("[hidden]"));
  assert.equal(button("Directory").getAttribute("aria-pressed"), "true");
  assert.ok(!find(".account-health"));
});
