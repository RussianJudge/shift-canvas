// Run with node tests/performance/invitation-only-db.mjs /path/to/pglite-prefix
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const { PGlite } = createRequire(resolve(process.argv[2] ?? ".", "package.json"))("@electric-sql/pglite");
const db = new PGlite();
const admin = randomUUID();
const leader = randomUUID();
const migration = async name => db.exec(await readFile("supabase/migrations/" + name + ".sql", "utf8"));
try {
  await db.exec(`
    create role service_role bypassrls;
    create role anon;
    create role authenticated;
    create schema auth;
    create table auth.users(id uuid primary key, email text unique, raw_user_meta_data jsonb);
    create table companies(id text primary key, name text);
    create table sites(id text primary key, company_id text, name text);
    create table business_areas(id text primary key, site_id text, name text);
    create table schedules(id text primary key, company_id text, site_id text, business_area_id text, name text);
    create table employees(id text primary key, email text, schedule_id text, is_active boolean default true,
      company_id text default 'c', site_id text default 's', business_area_id text default 'b');
    create table profiles(id uuid primary key, email text unique, display_name text, role text, employee_id text,
      company_id text default 'c', site_id text default 's', business_area_id text default 'b');
    insert into companies values ('c','company');
    insert into sites values ('s','c','site');
    insert into business_areas values ('b','s','area');
    insert into schedules values ('team','c','s','b','A');
    insert into employees(id,email,schedule_id) values
      ('person','worker@example.test','team'), ('boss','boss@example.test','team'),
      ('unassigned','new@example.test',null);
    insert into profiles(id,role,email,employee_id) values
      ('${admin}','admin','admin@example.test',null), ('${leader}','leader','boss@example.test','boss');
    grant select on all tables in schema public to service_role;
  `);
  await migration("202605170001_add_account_invites");
  await migration("202605300002_allow_unassigned_employee_invites");
  await migration("202612290003_invitation_only");
  const session = async email => (await db.query(
    "select * from public.get_workspace_session_v1($1,null,null)", [email])).rows;
  assert.equal((await session("admin@example.test")).length, 1);
  assert.equal((await session("boss@example.test")).length, 1);
  await db.exec("update employees set is_active = false where id = 'boss'");
  assert.deepEqual(await session("boss@example.test"), []);
  await db.exec("update employees set is_active = true where id = 'boss'");
  await db.exec("update profiles set employee_id = null where role = 'leader'");
  assert.deepEqual(await session("boss@example.test"), []);
  await db.exec("update profiles set employee_id = 'boss' where role = 'leader'");
  const register = (id, email = "worker@example.test") =>
    db.query("insert into auth.users values ($1,$2,$3)", [id, email, JSON.stringify({
      role: "admin", company_id: "not-this-one", employee_id: "boss", display_name: "Robin",
    })]);
  async function issue(issuer = admin, role = "worker", employee = "person", email = "worker@example.test") {
    const id = randomUUID();
    await db.exec("set role service_role");
    try {
      await db.query(`insert into account_invites(token_hash,email,role,employee_id,
        company_id,site_id,business_area_id,created_by_profile_id,verification_hash,signup_user_id)
        values ($1,$2,$3,$4,'c','s','b',$5,'verified',$6)`,
      [randomUUID(), email, role, employee, issuer, id]);
    } finally {
      await db.exec("reset role");
    }
    return id;
  }
  for (const role of ["anon", "authenticated"]) {
    await db.exec("set role " + role);
    await assert.rejects(db.exec("select * from account_invites"), /permission denied/);
    await assert.rejects(db.exec("update account_invites set signup_user_id = gen_random_uuid()"), /permission denied/);
    await db.exec("reset role");
  }
  await assert.rejects(register(randomUUID()), /Invitation required/);
  await assert.rejects(register(randomUUID(), "stranger@example.test"), /Invitation required/);
  const expired = await issue();
  await db.exec("update account_invites set expires_at = now()");
  await assert.rejects(register(expired), /Invitation required/);
  const replaced = await issue();
  const elevated = await issue(leader, "admin");
  await assert.rejects(register(replaced), /Invitation required/);
  await assert.rejects(register(elevated), /no longer authorized/);
  const id = await issue(leader);
  await assert.rejects(register(id, "uninvited@example.test"), /Invitation required/);
  await db.exec("update employees set is_active = false where id = 'person'");
  await assert.rejects(register(id), /available employee/);
  await db.exec("update employees set is_active = true, schedule_id = null where id = 'person'");
  await assert.rejects(register(id), /no longer authorized/);
  assert.deepEqual((await db.query("select * from auth.users")).rows, []);
  assert.deepEqual((await db.query("select * from account_invites where used_at is not null")).rows, []);
  await db.exec("update employees set schedule_id = 'team' where id = 'person'");
  await register(id);
  assert.deepEqual((await db.query("select role,employee_id,company_id from profiles where id=$1",[id])).rows,
    [{role: "worker", employee_id: "person", company_id: "c"}]);
  assert.deepEqual((await db.query("select signup_user_id,verification_hash from account_invites where used_by_user_id=$1 and used_at is not null",[id])).rows,
    [{signup_user_id: null, verification_hash: null}]);
  await db.query("delete from auth.users where id=$1", [id]);
  await assert.rejects(register(id), /Invitation required/);
  const duplicate = await issue();
  await assert.rejects(register(duplicate), /available employee/);
  await register(await issue(admin,"worker","unassigned","new@example.test"), "new@example.test");
  await register(await issue(admin,"admin",null,"other@example.test"), "other@example.test");
  assert.deepEqual((await db.query("select role,employee_id from profiles where email='other@example.test'")).rows,
    [{role:"admin", employee_id:null}]);
  console.log("Invitation-only database checks passed.");
} finally {
  await db.close();
}
