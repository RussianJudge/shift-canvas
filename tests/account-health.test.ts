import assert from "node:assert/strict";
import test from "node:test";
import { buildHealthReport, type HealthEmployee, type HealthProfile } from "../lib/account-health";
import type { AppSession } from "../lib/types";

const admin = {
  role: "admin", email: "admin@example.test", companyId: "c", activeSiteId: "s", activeBusinessAreaId: "a",
} as AppSession;
const employee: HealthEmployee = {
  id: "e", company_id: "c", site_id: "s", business_area_id: "a", is_active: true,
  first_name: "Robin", last_name: "Lee", email: "robin@example.test", schedule_id: "crew",
};
const login: HealthProfile = {
  id: "p", company_id: "c", site_id: "s", business_area_id: "a", employee_id: "e", role: "worker",
  display_name: "ROBIN LEE", email: "robin@example.test", updated_at: "2026-01-01",
};

function report(profiles: HealthProfile[], employees = [employee], session = admin) {
  return buildHealthReport(session, {
    employees, profiles, areas: [{ id: "a", name: "North" }], sites: [],
    schedules: [{ id: "crew", name: "4" }],
  });
}

test("admin-only report counts linked employees, not profile rows, and skips healthy records", () => {
  assert.deepEqual(report([login]), { linked: 1, employees: 1, accounts: 1, scope: "North", rows: [] });
  assert.throws(() => report([], [], { ...admin, role: "leader" }));
  assert.throws(() => report([], [], { ...admin, companyId: undefined }));
});

test("an existing login before hiring is a single review row, not two missing records", () => {
  const result = report([{ ...login, employee_id: null, email: " Robin@EXAMPLE.test " }]);
  assert.equal(result.linked, 0);
  assert.equal(result.rows.length, 1);
  assert.deepEqual(result.rows[0].issues, ["unlinked", "missing"]);
  assert.equal(result.rows[0].accounts[0].action, "link");
  assert.equal(result.rows[0].employee?.shift, "4");
});

test("do not reveal employees outside the selected view or offer cross-workspace matches", () => {
  const result = report([{ ...login, employee_id: null }, { ...login, id: "q", company_id: "other" }],
    [{ ...employee, business_area_id: "b", first_name: "Hidden" }]);
  assert.equal(result.employees, 0);
  assert.equal(result.accounts, 1);
  assert.equal(result.rows[0].accounts[0].action, null);
  assert.ok(result.rows[0].issues.includes("identity"));
  assert.doesNotMatch(JSON.stringify(result), /Hidden/);
});

test("two worker logins remain visible individually and cannot be mistaken for two employees", () => {
  const extra = { ...login, id: "q", email: "old@example.test" };
  const result = report([login, extra]);
  assert.equal(result.linked, 1);
  assert.equal(result.accounts, 2);
  assert.deepEqual(result.rows[0].issues, ["duplicate", "email"]);
  assert.deepEqual(result.rows[0].accounts.map(a => a.action), ["unlink", "unlink"]);
  assert.ok(report([login, { ...extra, role: "leader" }]).rows[0].accounts.every(a => !a.action));
});

test("flag conflicting ownership signals, not nicknames alone", () => {
  const mismatch = { ...login, display_name: "Another Person" };
  assert.equal(report([mismatch]).rows.length, 0);
  const rows = report([mismatch, { ...login, id: "q", email: "other@example.test", employee_id: null }]).rows;
  assert.equal(rows.length, 2);
  assert.ok(rows.every(r => r.issues.includes("identity") && !r.accounts[0].action));
});

test("matching display names expose a second login even when the roster uses a different name", () => {
  const nickname = { ...login, display_name: "Rob Lee" };
  const extra = { ...nickname, id: "new", employee_id: null, email: "another@example.test" };
  const rows = report([nickname, extra]).rows;
  assert.equal(rows.length, 2);
  assert.ok(rows.every(r => r.issues.includes("identity") && !r.accounts[0].action));
});

test("a missing employee shift is not an account problem; only the employee displays a home shift", () => {
  const unassigned = { ...employee, schedule_id: null };
  assert.deepEqual(report([login], [unassigned]).rows, []);
  const [row] = report([{ ...login, email: "other@example.test" }], [unassigned]).rows;
  assert.deepEqual(row.issues, ["email"]);
  assert.equal(row.employee?.shift, "Unassigned");
  assert.equal("shift" in row.accounts[0], false);
  assert.equal(row.accounts[0].action, null);
});

test("standalone admin logins and employees without logins are separate from actionable matches", () => {
  const result = report([{ ...login, role: "admin", employee_id: null, email: admin.email }]);
  assert.deepEqual(result.rows.map(row => row.issues), [["missing"], ["standalone"]]);
  assert.equal(result.rows[1].accounts[0].action, null);
});

test("only explicitly offboarded logins in the current scope can be permanently deleted", () => {
  const inactive = { ...employee, is_active: false };
  const archived = { ...inactive, offboarded_at: "2026-12-01" };
  const result = report([login], [archived]);
  assert.equal(result.employees, 0);
  assert.deepEqual(result.rows[0].issues, ["archived"]);
  assert.equal(result.rows[0].accounts[0].action, "delete");
  assert.equal(report([login], [inactive]).rows[0].accounts[0].action, null);
  assert.equal(report([login], [{ ...archived, site_id: "elsewhere" }]).rows[0].accounts[0].action, null);
  assert.equal(report([login], [archived], { ...admin, profileId: login.id }).rows[0].accounts[0].action, null);
});
