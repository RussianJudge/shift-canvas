// Run with an isolated installation: node tests/performance/account-health-db.mjs /tmp/pglite-prefix
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const { PGlite } = createRequire(resolve(process.argv[2] ?? ".", "package.json"))("@electric-sql/pglite");
const db = new PGlite();
const admin = "10000000-0000-0000-0000-000000000001";
const first = "10000000-0000-0000-0000-000000000002";
const extra = "10000000-0000-0000-0000-000000000003";

try {
  await db.exec(`
    create role service_role;
    create role anon;
    create role authenticated;
    create schema auth;
    create function auth.uid() returns uuid language sql as $$select null::uuid$$;
    create table companies (id text, name text);
    create table sites (id text, company_id text, name text);
    create table business_areas (id text, site_id text, name text);
    create table schedules (id text, company_id text, site_id text, business_area_id text, name text);
    create table employees (id text primary key, first_name text, last_name text, email text, schedule_id text,
      is_active boolean default true, company_id text default 'c', site_id text default 's', business_area_id text default 'b');
    create table profiles (id uuid primary key, email text, role text, display_name text,
      employee_id text, schedule_id text, company_id text default 'c', site_id text default 's',
      business_area_id text default 'b', updated_at timestamptz default now());
    create table mobile_sessions (user_id uuid);
    insert into employees (id,first_name,last_name,email,schedule_id) values ('e','Robin','Lee','robin@example.test','4');
    insert into profiles (id,email,role,display_name) values
      ('${admin}','a@example.test','admin','Admin'), ('${first}','robin@example.test','worker','ROBIN LEE');
    grant select,update on employees,profiles to service_role;
    grant select,delete on mobile_sessions to service_role;
  `);
  await db.exec(await readFile("supabase/migrations/202612290001_account_health.sql", "utf8"));
  await db.exec(await readFile("supabase/migrations/202612290002_employee_home_shift.sql", "utf8"));
  const { rows: [rights] } = await db.query(`
    select has_function_privilege('anon', oid, 'EXECUTE') as anon,
      has_function_privilege('authenticated', oid, 'EXECUTE') as browser
    from pg_proc where proname = 'repair_account_health_v1'
  `);
  assert.deepEqual(rights, { anon: false, browser: false });
  const versions = async () => (await db.query(`
    select jsonb_object_agg(id, updated_at) as v from profiles where role = 'worker'
  `)).rows[0].v;
  async function repair(action, profile, expected, actor = admin, area = "b") {
    await db.exec("set role service_role");
    try {
      const { rows } = await db.query(`select repair_account_health_v1(
        $1,$2,$3,'e','4','robin@example.test','Robin','Lee',$4,'s','c',$5) as ok`,
      [actor, action, profile, area, JSON.stringify(expected)]);
      return rows[0].ok;
    } finally {
      await db.exec("reset role");
    }
  }
  const initial = await versions();
  assert.equal(await repair("link", first, initial, extra), false);
  assert.equal(await repair("link", first, initial, admin, "other"), false);
  assert.equal(await repair("link", first, {}), false);
  assert.equal(await repair("link", first, initial), true);
  assert.equal(await repair("link", first, initial), false);
  assert.equal(await repair("unlink", first, initial), false);
  assert.equal(await repair("sync", first, initial), false);
  await db.exec(`
    insert into profiles (id,email,role,display_name,employee_id)
      values ('${extra}','old@example.test','worker','Robin Lee','e');
    insert into mobile_sessions values ('${first}'), ('${extra}');
  `);
  const both = await versions();
  assert.equal(await repair("unlink", first, initial), false);
  assert.equal(await repair("unlink", extra, both), true);
  assert.equal(await repair("unlink", first, both), false);
  assert.deepEqual((await db.query(`
    select employee_id,role from profiles where role = 'worker' order by id
  `)).rows, [
    { employee_id: "e", role: "worker" },
    { employee_id: null, role: "worker" },
  ]);
  assert.deepEqual((await db.query("select schedule_id from employees")).rows, [{ schedule_id: "4" }]);
  assert.deepEqual((await db.query("select * from mobile_sessions")).rows, [{ user_id: first }]);
  console.log("Account health repair checks passed.");
} finally {
  await db.close();
}
