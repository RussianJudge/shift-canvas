// Disposable Postgres exercise. See docs/website-performance-baseline.md.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

test("overtime picker: distinct future months, scoped roles, no direct API access", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create table profiles(email text unique, role text, company_id text, site_id text, business_area_id text);
    create table sites(id text primary key, company_id text);
    create table business_areas(id text primary key, site_id text);
    create table completed_sets(month_key text, company_id text, site_id text, business_area_id text);
    create table manual_overtime_postings(like completed_sets);
    create table overtime_claims(assignment_date date, company_id text, site_id text, business_area_id text);
    grant select on all tables in schema public to service_role;
    insert into sites values ('one','a'), ('two','a'), ('foreign','b');
    insert into business_areas values ('x','one'), ('y','one'), ('z','two'), ('out','foreign');
    insert into profiles values ('admin','admin','a','one','x'), ('lead','leader','a','one','x'),
      ('worker','worker','a','one','x'), ('other','worker','b','foreign','out');
    insert into completed_sets values ('2026-11','a','one','x'), ('2026-12','a','one','x'), ('2027-05','a','two','z');
    insert into manual_overtime_postings values ('2027-01','a','one','x'), ('2027-03','a','one','y');
    insert into overtime_claims select '2026-12-12','a','one','x' from generate_series(1,1100);
    insert into overtime_claims values ('2027-02-01','a','one','x'), ('2028-02-01','b','foreign','out'),
      ('2026-11-30','a','one','x');
  `);
  await db.exec(readFileSync(resolve(__dirname, "../../supabase/migrations/202612170003_overtime_months.sql"), "utf8"));
  async function months(email, site = null, area = null, month = "2026-12") {
    const { rows } = await db.query("select public.get_overtime_months_v1($1,$2,$3,$4) as months", [email, site, area, month]);
    return rows[0].months;
  }
  for (const role of ["anon", "authenticated"]) {
    await db.exec("set role " + role);
    await assert.rejects(months("admin"), /permission denied for function get_overtime_months_v1/);
    await db.exec("reset role");
  }
  await db.exec("set role service_role");
  const local = ["2026-12", "2027-01", "2027-02"];
  assert.deepEqual(await months("missing"), []);
  assert.deepEqual(await months("worker", "two", "z"), local);
  assert.deepEqual(await months("lead"), local);
  assert.deepEqual(await months("admin"), [...local, "2027-03", "2027-05"]);
  assert.deepEqual(await months("admin", "one"), [...local, "2027-03"]);
  assert.deepEqual(await months("admin", "one", "y"), ["2027-03"]);
  assert.deepEqual(await months("admin", "foreign"), []);
  assert.deepEqual(await months("admin", null, "x"), []);
  assert.deepEqual(await months("admin", "two", "x"), []);
  assert.deepEqual(await months("other"), ["2028-02"]);
  assert.deepEqual(await months("worker", null, null, "2027-03"), []);
});
