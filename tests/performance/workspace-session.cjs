// Isolated PostgreSQL test. See docs/website-performance-baseline.md for setup.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

test("workspace session RPC permissions, scope and current profile", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create function auth.uid() returns uuid language sql as $$select '10000000-0000-0000-0000-000000000001'::uuid$$;
    create table auth.users(id uuid primary key, email text, raw_user_meta_data jsonb);
    create table companies (id text, name text);
    create table sites (id text, company_id text, name text);
    create table business_areas (id text, site_id text, name text);
    create table employees (id text, company_id text, site_id text, business_area_id text, schedule_id text,
      first_name text, last_name text, email text, is_active boolean default true);
    create table schedules (id text, company_id text, site_id text, business_area_id text, name text);
    create table profiles (email text unique, display_name text, role text, company_id text,
      site_id text, business_area_id text, employee_id text, schedule_id text, id uuid primary key, updated_at timestamptz default now());
    grant select on all tables in schema public to service_role;
    insert into companies values ('a','A'), ('b','B');
    insert into sites values ('one','a','One'), ('two','a','Two'), ('foreign','b','Foreign');
    insert into business_areas values ('x','one','X'), ('y','two','Y'), ('z','foreign','Z');
    insert into employees values ('employee','a','one','x','current');
    insert into schedules values ('old','a','one','x','Old'), ('current','a','one','x','Current');
    insert into profiles values ('test','Test','admin','a','one','x','employee','old',auth.uid());
  `);
  await db.exec(readFileSync(resolve(__dirname, "../../supabase/migrations/202612170001_workspace_session.sql"), "utf8"));
  await db.exec(readFileSync(resolve(__dirname, "../../supabase/migrations/202612290002_employee_home_shift.sql"), "utf8"));
  await db.exec(`
    create trigger on_auth_user_created after insert on auth.users
      for each row execute function public.handle_new_auth_user();
    insert into employees values ('new','a','one','x','current','Lee','Smith','lee@example.test');
    insert into auth.users values (gen_random_uuid(), 'LEE@example.test', '{}'),
      (gen_random_uuid(), 'no-match@example.test', '{}');
  `);
  assert.deepEqual((await db.query("select employee_id,display_name from profiles where email='lee@example.test'")).rows,
    [{ employee_id: "new", display_name: "Lee Smith" }]);
  assert.deepEqual((await db.query("select employee_id from profiles where email='no-match@example.test'")).rows,
    [{ employee_id: null }]);
  await assert.rejects(db.query("select schedule_id from profiles"), /does not exist/);
  const current = async () => (await db.query("select public.current_schedule_id() as id")).rows[0].id;
  assert.equal(await current(), "current");
  async function lookup(site = null, area = null) {
    const { rows } = await db.query("select * from public.get_workspace_session_v1('test', $1, $2)", [site, area]);
    return rows;
  }
  for (const role of ["anon", "authenticated"]) {
    await db.exec("set role " + role);
    await assert.rejects(lookup(), /permission denied for function get_workspace_session_v1/);
    await db.exec("reset role");
  }
  await db.exec("set role service_role");
  const expected = {
    email: "test", display_name: "Test", role: "admin", employee_id: "employee",
    schedule_id: "current", schedule_name: "Current", company_id: "a", company_name: "A",
    site_id: "one", site_name: "One", business_area_id: "x", business_area_name: "X",
  };
  assert.deepEqual(await lookup(), [expected]);
  assert.deepEqual(await lookup("two"), [expected]);
  assert.deepEqual(await lookup("two", "y"), [expected]);
  assert.deepEqual(await lookup("two", "x"), []);
  assert.deepEqual(await lookup(null, "y"), []);
  assert.deepEqual(await lookup("foreign"), []);
  assert.deepEqual(await lookup("foreign", "z"), []);

  async function change(sql) {
    await db.exec("reset role; " + sql + "; set role service_role");
  }
  await change("update employees set schedule_id = 'old' where id = 'employee'");
  assert.deepEqual(await lookup(), [{ ...expected, schedule_id: "old", schedule_name: "Old" }]);
  assert.equal(await current(), "old");
  await change("update profiles set role = 'worker'; update employees set schedule_id = null");
  assert.equal(await current(), null);
  assert.deepEqual(await lookup("two", "y"), [{ ...expected, role: "worker", schedule_id: null, schedule_name: null }]);
  await change("update employees set company_id = 'b'");
  assert.deepEqual(await lookup(), []);
  await change("update employees set company_id = 'a', site_id = 'two'");
  assert.deepEqual(await lookup(), []);
  await change("update employees set site_id = 'one', business_area_id = 'y'");
  assert.deepEqual(await lookup(), []);
  await change("update employees set site_id = 'one', business_area_id = 'x', schedule_id = 'old'");
  await change("update schedules set company_id = 'b' where id = 'old'");
  assert.deepEqual(await lookup(), []);
  await change("update profiles set employee_id = null, role = 'leader'");
  assert.deepEqual(await lookup(), [{ ...expected, role: "leader", employee_id: null, schedule_id: null, schedule_name: null }]);
  assert.equal(await current(), null);
  await change("update profiles set business_area_id = 'y'");
  assert.deepEqual(await lookup(), []);
  await change("update profiles set site_id = 'foreign', business_area_id = 'z'");
  assert.deepEqual(await lookup(), []);
  await change("delete from profiles");
  assert.deepEqual(await lookup(), []);
});
