import assert from "node:assert/strict";
import test from "node:test";
import { resolveSessionSchedule, type SessionProfile } from "../lib/session-schedule";

const scope = { company_id: "company", site_id: "site", business_area_id: "area" };
const shift = { ...scope, id: "schedule-604", name: "4" };
const employee = { ...scope, id: "e", is_active: true, schedule_id: shift.id, shift };
const profile: SessionProfile = {
  ...scope, id: "profile", employee_id: employee.id, employee, email: "worker@example.test", display_name: "Worker", role: "worker",
};

test("the session follows the linked employee after a transfer without a profile update", () => {
  assert.deepEqual(resolveSessionSchedule(profile), { id: shift.id, name: "4" });
  const next = { ...shift, id: "schedule-602", name: "2" };
  const moved = { ...employee, schedule_id: next.id, shift: next };
  assert.deepEqual(resolveSessionSchedule({ ...profile, employee: moved }), { id: next.id, name: "2" });
});

test("only admins may be standalone; an unassigned employee still has access", () => {
  const legacy = { ...profile, schedule_id: "old" };
  const noShift = { id: null, name: null };
  const standalone = { ...legacy, employee_id: null, employee: null };
  assert.equal(resolveSessionSchedule(standalone), null);
  assert.equal(resolveSessionSchedule({ ...standalone, role: "leader" }), null);
  assert.deepEqual(resolveSessionSchedule({ ...standalone, role: "admin" }), noShift);
  assert.equal(resolveSessionSchedule({ ...profile, employee: { ...employee, is_active: false } }), null);
  assert.deepEqual(resolveSessionSchedule({ ...legacy, employee: { ...employee, schedule_id: null, shift: null } }), noShift);
});

test("a broken link or nonexistent shift is not a valid unassigned session", () => {
  assert.equal(resolveSessionSchedule({ ...profile, employee: null }), null);
  assert.equal(resolveSessionSchedule({ ...profile, employee_id: "other" }), null);
  assert.equal(resolveSessionSchedule({ ...profile, employee: { ...employee, shift: null } }), null);
  assert.equal(resolveSessionSchedule({ ...profile, employee: { ...employee, schedule_id: "other" } }), null);
});

test("both the employee and shift must match all three profile scope fields", () => {
  for (const key of Object.keys(scope)) {
    assert.equal(resolveSessionSchedule({ ...profile, employee: { ...employee, [key]: "other" } }), null);
    assert.equal(resolveSessionSchedule({
      ...profile, employee: { ...employee, shift: { ...shift, [key]: "other" } },
    }), null);
  }
});
