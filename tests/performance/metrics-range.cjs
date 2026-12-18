// Disposable Postgres exercise. See docs/website-performance-baseline.md.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

test("grouped metrics: roles, marker coverage, date boundaries, cold/warm SQL cost", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create table profiles(email text unique, role text, company_id text, site_id text, business_area_id text);
    create table sites(id text primary key, company_id text);
    create table business_areas(id text primary key, site_id text);
    create table schedule_assignments(employee_id text, schedule_id text, competency_id text, time_code_id text,
      notes text, assignment_date date, company_id text, site_id text, business_area_id text);
    create table sub_schedules(id text, summary_time_code_id text, company_id text, site_id text, business_area_id text);
    create table sub_schedule_assignments(employee_id text, sub_schedule_id text, notes text, assignment_date date,
      company_id text, site_id text, business_area_id text);
    create table overtime_claims(id int, employee_id text, schedule_id text, competency_id text, assignment_date date,
      company_id text, site_id text, business_area_id text);
    grant select on all tables in schema public to service_role;
    insert into sites values ('one','a'), ('two','a'), ('foreign','b');
    insert into business_areas values ('x','one'), ('y','one'), ('z','two'), ('out','foreign');
    insert into profiles values ('admin','admin','a','one','x'), ('lead','leader','a','one','x'),
      ('worker','worker','a','one','x'), ('other','worker','b','foreign','out');
    insert into schedule_assignments values
      ('first','home','a',null,'OT|coverage:c','2024-02-29','a','one','x'),
      ('second','home','a',null,'MUT|person','2024-02-28','a','one','x'),
      ('third','away','a',null,'private','2024-02-27','a','one','y'),
      ('fourth','away','a',null,null,'2024-02-27','a','two','z'),
      ('foreign','away','a',null,null,'2024-02-28','b','foreign','out');
    insert into sub_schedules values ('sub','work','a','one','x');
    insert into sub_schedule_assignments values ('first','sub','private','2024-02-28','a','one','x'),
      ('foreign','sub',null,'2024-02-28','b','foreign','out');
    insert into overtime_claims values (2,'first','home','a','2024-02-29','a','one','x'),
      (1,'second',null,'b','2024-02-29','a','one','x'), (3,'foreign',null,'b','2024-02-29','b','foreign','out');
    insert into schedule_assignments
      select 'e' || (n % 160), 't' || (n % 4), 'c' || (n % 20), null, null,
        date '2026-12-15' - (n / 160), 'a','one','x' from generate_series(0,10499) n;
    create index on schedule_assignments(assignment_date, employee_id);
    analyze schedule_assignments;
  `);
  await db.exec(readFileSync(resolve(__dirname, "../../supabase/migrations/202612170004_metrics_range.sql"), "utf8"));
  async function read(email, site = null, area = null, start = "2024-02-27", end = "2024-02-29") {
    const { rows } = await db.query("select public.get_metrics_range_v1($1,$2,$3,$4,$5) as data", [email, site, area, start, end]);
    return rows[0].data;
  }
  for (const role of ["anon", "authenticated"]) {
    await db.exec("set role " + role);
    await assert.rejects(read("admin"), /permission denied for function get_metrics_range_v1/);
    await db.exec("reset role");
  }
  await db.exec("set role service_role");
  const raw = "select employee_id, schedule_id, assignment_date, competency_id, time_code_id, notes from schedule_assignments where company_id='a' and site_id='one' and business_area_id='x' and assignment_date between '2026-01-01' and '2026-12-31' order by assignment_date, employee_id, schedule_id";
  const grouped = "select get_metrics_range_v1('lead',null,null,'2026-01-01','2026-10-31'), get_metrics_range_v1('lead',null,null,'2026-11-01','2026-12-31')";
  const timed = async sql => {
    const plan = await db.query("explain (analyze, format json) " + sql);
    return plan.rows[0]["QUERY PLAN"][0]["Execution Time"];
  };
  for (const run of ["first", "repeat"]) {
    t.diagnostic(run + " SQL ms (unpaged lower bound vs grouped): " + await timed(raw) + " / " + await timed(grouped));
  }
  const facts = (await db.query(grouped.replace("), get", ") as older, get") + " as recent")).rows[0];
  const rawBytes = JSON.stringify((await db.query(raw)).rows).length;
  const bytes = JSON.stringify(facts).length;
  t.diagnostic("raw / grouped JSON bytes: " + rawBytes + " / " + bytes);
  assert.ok(bytes < rawBytes * 0.1);
  const keys = Object.values(facts).flatMap(rows => rows.main.flatMap(([id,,,,,days]) =>
    days.map(day => id + ":" + (day + (rows === facts.recent ? 304 : 0)))));
  assert.equal(new Set(keys).size, 10500);
  const empty = { main: [], sub: [], claims: [] };
  assert.deepEqual(await read("worker"), empty);
  assert.deepEqual(await read("unknown"), empty);
  assert.deepEqual(await read("admin", "foreign"), empty);
  assert.deepEqual(await read("admin", null, "x"), empty);
  const local = await read("lead", "two", "z");
  assert.deepEqual(local.main.sort(), [
    ["first", "home", "a", null, "OT|coverage:c", [2]],
    ["second", "home", "a", null, "MUT|", [1]],
  ]);
  assert.deepEqual(local.claims, [["second", null, "b", "2024-02-29"], ["first", "home", "a", "2024-02-29"]]);
  assert.deepEqual(local.sub, [["first", "sub", "work", null, [1]]]);
  assert.equal((await read("admin", "one", "x")).main.length, 2);
  assert.equal((await read("admin", "one")).main.length, 3);
  const all = await read("admin");
  assert.equal(all.main.length, 4);
  assert.doesNotMatch(JSON.stringify(all), /private|foreign|person/);
});
