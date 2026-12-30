const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { fixtureSession } = require("../performance-fixture.ts");

let session = fixtureSession("admin");
const scope = { company_id: session.companyId, site_id: session.siteId, business_area_id: session.businessAreaId };
const actor = { ...scope, role: "admin", id: session.profileId, email: session.email, employee_id: null };
const person = { ...scope, id: "target", first_name: "Test", last_name: "User", email: "test@example.test", is_active: true };
const login = { ...scope, id: randomUUID(), role: "worker", employee_id: person.id, email: person.email, display_name: "Test User" };
const tables = { employees: [person], profiles: [actor, login], schedules: [], sites: [], business_areas: [] };
const calls = [];
let rpcMissing = true;
let banned = false;
let deletions = 0;

function stub(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub("next/cache", { revalidatePath() {} });
stub("next/server", { after() {} });
stub("../../lib/auth.ts", { getAppSession: async () => session });
stub("../../lib/email.tsx", {});

globalThis.fetch = async (url, init) => {
  const { origin, pathname } = new URL(url);
  assert.equal(origin, "https://fixture.invalid");
  if (pathname === "/rest/v1/rpc/offboard_employee_v1") {
    calls.push(JSON.parse(init.body));
    if (rpcMissing) return Response.json({ code: "PGRST202", message: "Missing" }, { status: 404 });
    Object.assign(person, { offboarded_at: "2026-12-29", is_active: false });
    return Response.json([]);
  }
  if (pathname === "/auth/v1/admin/users/" + login.id) {
    if (init.method === "DELETE") deletions++;
    return Response.json({ id: login.id, email: login.email, banned_until: banned ? "9999-12-31T00:00:00Z" : null });
  }
  assert.equal(init.method, "GET");
  return Response.json(tables[pathname.split("/").at(-1)]);
};

const { removeEmployee, savePersonnel } = require("../../app/actions.ts");
const { loadAccountHealth, deleteArchivedLogin, repairAccountHealth } = require("../../app/personnel/account-health-actions.ts");

(async () => {
  const confirmation = { profileId: login.id, confirmation: login.email, revision: "" };
  assert.equal((await deleteArchivedLogin(confirmation)).ok, false);
  assert.equal((await savePersonnel({ updates: [], deletedEmployeeIds: [person.id] })).ok, false);
  assert.equal((await removeEmployee(session.employeeId)).ok, false);
  session = fixtureSession("worker");
  assert.equal((await removeEmployee(person.id)).ok, false);
  assert.equal(calls.length, 0);
  session = fixtureSession("admin");
  assert.match((await removeEmployee(person.id)).message, /migration/);
  assert.equal(person.is_active, true);
  assert.deepEqual(calls[0], { p_actor: actor.id, p_company: scope.company_id, p_employee: person.id,
    p_site: scope.site_id, p_area: scope.business_area_id });
  rpcMissing = false;
  assert.equal((await removeEmployee(person.id)).ok, true);
  const report = await loadAccountHealth();
  assert.equal(report.ok, true);
  confirmation.revision = report.report.rows.find(row => row.issues.includes("archived")).revision;
  assert.equal((await repairAccountHealth({ ...confirmation, action: "delete" })).ok, false);
  assert.equal((await deleteArchivedLogin(confirmation)).ok, false); // no Auth ban yet
  banned = true;
  assert.equal((await deleteArchivedLogin({ ...confirmation, confirmation: "wrong@example.test" })).ok, false);
  session = fixtureSession("leader");
  assert.equal((await deleteArchivedLogin(confirmation)).ok, false);
  session = fixtureSession("admin");
  login.updated_at = "changed";
  assert.equal((await deleteArchivedLogin(confirmation)).ok, false);
  assert.equal(deletions, 0);
  delete login.updated_at;
  assert.equal((await deleteArchivedLogin(confirmation)).ok, true);
  assert.equal(deletions, 1);
  console.log("offboarding actions passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
