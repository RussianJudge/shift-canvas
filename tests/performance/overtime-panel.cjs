// Run with node --import tsx --test and disposable jsdom (see performance notes).
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const React = require("react");
const { act } = React;

test("Overtime: lazy claims, identity races, retry, release from both surfaces and posting deletion", async t => {
  const { window } = new JSDOM('<div id="root"></div>', { url: "https://fixture.invalid" });
  Object.assign(globalThis, { window, document: window.document, HTMLElement: window.HTMLElement, React, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = require("react-dom/client");
  const root = createRoot(document.getElementById("root"));
  t.after(async () => {
    await act(() => root.unmount());
    window.close();
  });

  const requests = [], released = [], claimed = [], deleted = [];
  let refreshes = 0;
  function stub(name, exports) {
    const id = require.resolve(name);
    const original = require.cache[id];
    require.cache[id] = { id, filename: id, loaded: true, exports };
    t.after(() => { if (original) require.cache[id] = original; else delete require.cache[id]; });
  }
  stub("next/navigation", { useRouter: () => ({ refresh: () => { refreshes++; } }) });
  const success = { ok: true, message: "Saved" };
  stub("../../app/actions.ts", {
    loadMyOvertimeClaims: employeeId => new Promise(resolve => requests.push({ employeeId, resolve })),
    releaseOvertimePosting: async input => { released.push(input); return success; },
    claimOvertimePosting: async input => { claimed.push(input); return success; },
    deleteManualOvertimePosting: async input => { deleted.push(input); return success; },
  });

  const { OvertimePanel } = require("../../components/overtime-panel.tsx");
  const employees = ["Amy", "Bob"].map(name => ({ id: name, name, scheduleId: "home", competencyIds: ["c"] }));
  const team = { id: "home", name: "1", employees, competencyIds: ["c"], startDate: "2099-01-01",
    dayShiftDays: 2, nightShiftDays: 2, offDays: 4 };
  const viewer = { role: "admin", displayName: "Admin", employeeId: null };
  const posting = { id: "m", scheduleId: "away", competencyId: "c", slotCount: 2, dates: ["2099-01-06"], shiftKind: "DAY" };
  const snapshot = {
    month: "2099-01", completedSets: [], assignments: [], overtimeClaims: [], subScheduleAssignments: [],
    subSchedules: [], manualOvertimePostings: [posting], timeCodes: [],
    competencies: [{ id: "c", code: "OPS", label: "Operator", colorToken: "blue", requiredStaff: 2 }],
    schedules: [team, { ...team, id: "away", name: "2", employees: [], startDate: "2099-01-06" }],
  };
  await act(() => root.render(React.createElement(OvertimePanel, { viewer, snapshot, availableMonths: [snapshot.month] })));
  function click(text, scope = document) {
    const button = [...scope.querySelectorAll("button")].find(b => b.textContent.trim() === text);
    assert.ok(button && !button.disabled, text);
    return act(async () => { button.click(); });
  }
  const dialog = () => document.querySelector('[role="dialog"]');
  const respond = (i, result) => act(async () => requests[i].resolve(result));
  const choose = async (index, value) => act(() => {
    const select = document.querySelectorAll("select")[index];
    select.value = value;
    select.dispatchEvent(new window.Event("change", { bubbles: true }));
  });
  const claim = { id: "one", date: posting.dates[0], employeeId: "Bob", scheduleId: "away", competencyId: "c" };
  assert.equal(requests.length, 0);
  await choose(2, "shift");
  await click("My claims");
  assert.match(dialog().textContent, /Loading future claims/);
  await choose(0, "Bob");
  assert.deepEqual(requests.map(r => r.employeeId), ["Amy", "Bob"]);
  await respond(1, { ok: false });
  await respond(0, { ok: true, claims: [] });
  assert.match(dialog().textContent, /Could not load/);
  await click("Retry");
  await respond(2, { ok: true, claims: [claim] });
  assert.match(dialog().textContent, /Bob/);
  assert.match(dialog().textContent, /OPS/);
  await click("Release");
  assert.equal(released[0].employeeId, "Bob");
  assert.deepEqual(released[0].dates, [claim.date]);
  assert.equal(requests[3].employeeId, "Bob");
  await click("Close");
  await click("My claims");
  await respond(4, { ok: true, claims: [] });
  await respond(3, { ok: true, claims: [claim] });
  assert.match(dialog().textContent, /No future claims/);
  await click("Close");
  await click("Eligible employees");
  assert.match(dialog().textContent, /Amy/);
  await click("Close");
  await click("Calendar");
  assert.match(dialog().textContent, /OPS/);
  await click("Close");
  await click("Claim posting");
  assert.equal(claimed[0].employeeId, "Bob");
  await click("Release posting");
  assert.equal(released[1].employeeId, "Bob");
  await click("Delete posting");
  await click("Delete posting", dialog());
  assert.deepEqual(deleted, [{ postingId: "m" }]);
  assert.equal(requests.length, 5, "mutations with modal closed must not fetch future claims");
  assert.equal(document.querySelectorAll("select")[2].value, "shift");
  assert.equal(refreshes, 4);
});
