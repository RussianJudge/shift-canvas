// Real server actions and query builders, with no live Auth, mail or database calls.
const assert = require("node:assert/strict");
const { fixtureSession } = require("../performance-fixture.ts");
const { inviteHash } = require("../../lib/account-invites.ts");
const issuer = fixtureSession("admin");
const worker = fixtureSession("worker");
const person = { id: "e", email: worker.email, is_active: true, company_id: issuer.companyId,
  site_id: issuer.siteId, business_area_id: issuer.businessAreaId, schedule_id: issuer.scheduleId };
const mail = [];
let session = issuer;
let invite;
let created;
let signedIn;
let rejectReservation = false;

function stub(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub("next/cache", { revalidatePath() {} });
stub("next/headers", {});
stub("next/navigation", { redirect(path) { throw new Error(path); } });
stub("../../lib/auth.ts", {
  getAppSession: async () => session, setAppSession: async account => { signedIn = account; },
  getSessionHomePath: () => "/schedule",
});
stub("../../lib/account-session.ts", {
  verifyPassword: async () => ({ ok: true, user: { id: created.id } }),
  loadAccountSession: async () => ({ ok: true, session: worker }),
});
stub("../../lib/email.tsx", {
  buildCreateAccountInviteUrl: token => "https://fixture.invalid/sign-up?invite=" + token,
  sendAccountInviteEmail: async input => { mail.push(input); },
});

globalThis.fetch = async (input, init) => {
  const url = new URL(input);
  assert.equal(url.origin, "https://fixture.invalid");
  const query = url.searchParams;
  const body = init.body ? JSON.parse(init.body) : null;
  if (url.pathname === "/auth/v1/admin/users") {
    assert.equal(init.method, "POST");
    assert.equal(invite.signup_user_id, body.id);
    created = body;
    return Response.json({ id: body.id, email: body.email });
  }
  const table = url.pathname.split("/").at(-1);
  if (table === "employees") return Response.json([person]);
  if (table === "profiles") return Response.json(query.get("email") === "eq." + issuer.email ? [{ id: "issuer" }] : []);
  assert.equal(table, "account_invites");
  if (init.method === "POST") {
    invite = { ...body, id: "invite", used_at: null, expires_at: new Date(Date.now() + 60000).toISOString() };
    return new Response(null, { status: 201 });
  }
  if (init.method === "GET") {
    return Response.json(query.get("token_hash") === "eq." + invite.token_hash ? [invite] : []);
  }
  assert.equal(init.method, "PATCH");
  assert.equal(query.get("used_at"), "is.null");
  assert.ok(query.has("expires_at"));
  if (body.signup_user_id) {
    assert.equal(query.get("verification_hash"), "eq." + invite.verification_hash);
    if (rejectReservation) return Response.json(null);
  } else {
    assert.equal(query.get("verification_sends"), "eq." + invite.verification_sends);
  }
  Object.assign(invite, body);
  return Response.json({ id: invite.id });
};

const { createAccountInvite, signUp, requestInviteVerification } = require("../../app/auth-actions.ts");
function form(values) {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
}

async function run() {
  const input = { email: worker.email, firstName: "Robin", lastName: "Lee", employeeId: "e", role: "worker" };
  session = worker;
  assert.equal((await createAccountInvite(input)).ok, false);
  session = fixtureSession("leader");
  assert.equal((await createAccountInvite({ ...input, role: "admin" })).ok, false);
  session = issuer;
  assert.equal((await createAccountInvite({ ...input, email: "other@example.invalid" })).ok, false);
  const result = await createAccountInvite(input);
  assert.equal(result.ok, true, result.message);
  const inviteToken = new URL(result.inviteUrl).searchParams.get("invite");
  assert.equal(inviteHash(inviteToken), invite.token_hash);
  assert.equal(inviteHash(mail[0].verification), invite.verification_hash);
  assert.equal(invite.created_by_profile_id, "issuer");
  assert.ok(!JSON.stringify(result).includes(mail[0].verification));
  const submit = { ...input, role: "admin", password: "test-password", confirmPassword: "test-password", inviteToken };
  await assert.rejects(signUp(form({})), /invite-invalid/);
  await assert.rejects(signUp(form(submit)), /invite-invalid/);
  await assert.rejects(signUp(form({ ...submit, verification: "a".repeat(64) })), /invite-invalid/);
  await assert.rejects(requestInviteVerification(form(submit)), /invite-limited/);
  invite.verification_sent_at = new Date(0).toISOString();
  await assert.rejects(requestInviteVerification(form({ ...submit, email: "other@example.invalid" })), /invite-sent/);
  assert.equal(mail[1].to, worker.email);
  await assert.rejects(signUp(form({ ...submit, verification: mail[0].verification })), /invite-invalid/);
  submit.verification = mail[1].verification;
  await assert.rejects(signUp(form({ ...submit, email: "other@example.invalid" })), /invite-email-mismatch/);
  await assert.rejects(signUp(form({ ...submit, confirmPassword: "incorrect" })), /password-mismatch/);
  invite.used_at = new Date().toISOString();
  await assert.rejects(signUp(form(submit)), /invite-used/);
  invite.used_at = null;
  const expiry = invite.expires_at;
  invite.expires_at = new Date(0).toISOString();
  await assert.rejects(signUp(form(submit)), /invite-expired/);
  invite.expires_at = expiry;
  rejectReservation = true;
  await assert.rejects(signUp(form(submit)), /invite-invalid/);
  assert.equal(created, undefined);
  rejectReservation = false;
  await assert.rejects(signUp(form(submit)), /\/schedule/);
  assert.equal(created.email, worker.email);
  assert.equal(created.email_confirm, true);
  assert.deepEqual(created.user_metadata, { first_name: "Robin", last_name: "Lee", display_name: "Robin Lee" });
  assert.equal(signedIn.role, "worker");
  console.log("invitation checks passed");
}
run().catch(error => { console.error(error); process.exitCode = 1; });
