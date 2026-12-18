// Isolated PostgreSQL test. See docs/website-performance-baseline.md for setup.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

test("mutual year RPC: scope, permissions, complete dates and independent offers", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  const migrate = file => db.exec(readFileSync(resolve(__dirname, "../../supabase/migrations", file), "utf8"));
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create table profiles(email text unique, role text, company_id text, site_id text, business_area_id text);
    create table sites(id text primary key, company_id text);
    create table business_areas(id text primary key, site_id text);
    create table employees(id text primary key);
    create table schedules(id text primary key);
    insert into employees values ('e'), ('f'), ('g');
    insert into schedules values ('home'), ('other');
    insert into sites values ('one','a'), ('two','a'), ('foreign','b');
    insert into business_areas values ('x','one'), ('y','one'), ('z','two'), ('out','foreign');
    insert into profiles values ('admin','admin','a','one','x'), ('lead','leader','a','one','x'),
      ('worker','worker','a','one','x'), ('other','worker','b','foreign','out');
  `);
  await migrate("202604050001_add_mutual_shift_swaps.sql");
  await migrate("202604250001_add_mutual_leader_approval.sql");
  for (const table of ["postings", "posting_dates", "applications", "application_dates"]) {
    await db.exec(`alter table mutual_shift_${table} add company_id text not null default 'a',
      add site_id text not null default 'one', add business_area_id text not null default 'x';`);
  }
  await db.exec(`
    grant select on all tables in schema public to service_role;
    insert into mutual_shift_postings
      (id, owner_employee_id, owner_schedule_id, status, month_key, company_id, site_id, business_area_id)
      select b.id, 'e', 'home', 'open', '2026-12', s.company_id, s.id, b.id from business_areas b
      join sites s on s.id = b.site_id;
    update mutual_shift_postings set status = 'accepted', accepted_application_id = 'app',
      owner_leader_approved_by_name = 'Lead' where id = 'x';
    insert into mutual_shift_posting_dates (posting_id, swap_date, shift_kind, company_id, site_id, business_area_id)
      select id, '2026-12-31', 'DAY', company_id, site_id, business_area_id from mutual_shift_postings;
    insert into mutual_shift_posting_dates (posting_id, swap_date, shift_kind) values
      ('x','2027-01-01','NIGHT'), ('x','2026-12-30','NIGHT');
    insert into mutual_shift_applications
      (id, posting_id, applicant_employee_id, applicant_schedule_id, status) values
      ('app','x','f','other','accepted'), ('offer','x','g','other','withdrawn');
    insert into mutual_shift_application_dates (application_id,swap_date,shift_kind) values
      ('app','2027-02-01','NIGHT'), ('app','2026-12-22','DAY'), ('offer','2026-12-23','DAY');
    -- Even a mismatched child linking to an in-scope posting stays private.
    insert into mutual_shift_applications
      (id, posting_id, applicant_employee_id, applicant_schedule_id, status, company_id, site_id, business_area_id)
      values ('hidden','x','f','other','open','b','foreign','out');
    insert into mutual_shift_application_dates (application_id,swap_date,shift_kind,company_id,site_id,business_area_id)
      values ('app','2027-01-12','DAY','b','foreign','out');
    insert into mutual_shift_posting_dates (posting_id,swap_date,shift_kind,company_id,site_id,business_area_id)
      values ('x','2028-01-12','DAY','b','foreign','out');
  `);
  await migrate("202612170002_mutual_year.sql");
  async function lookup(email, site = null, area = null, year = 2026) {
    const { rows } = await db.query("select public.get_mutual_year_v1($1,$2,$3,$4) as result", [email, site, area, year]);
    return rows[0].result;
  }
  for (const role of ["anon", "authenticated"]) {
    await db.exec("set role " + role);
    await assert.rejects(lookup("admin"), /permission denied for function get_mutual_year_v1/);
    await db.exec("reset role");
  }
  await db.exec("set role service_role");
  const ids = async (...args) => (await lookup(...args)).postingRows.map(row => row.id);
  assert.deepEqual(await ids("missing"), []);
  assert.deepEqual(await ids("worker", "two", "z"), ["x"]);
  assert.deepEqual(await ids("lead"), ["x"]);
  assert.deepEqual(await ids("admin"), ["x", "y", "z"]);
  assert.deepEqual(await ids("admin", "one"), ["x", "y"]);
  assert.deepEqual(await ids("admin", "one", "y"), ["y"]);
  assert.deepEqual(await ids("admin", "foreign"), []);
  assert.deepEqual(await ids("admin", "two", "x"), []);
  assert.deepEqual(await ids("admin", null, "x"), []);
  assert.deepEqual(await ids("other"), ["out"]);
  const swap = await lookup("worker");
  assert.deepEqual(await lookup("worker", null, null, 2027), swap);
  assert.deepEqual(await lookup("worker", null, null, 2028), {
    postingRows: [], postingDates: [], applications: [], applicationDates: [],
  });
  assert.equal(swap.postingRows[0].owner_leader_approved_by_name, "Lead");
  assert.equal(swap.postingRows[0].accepted_application_id, "app");
  assert.deepEqual(swap.applications.map(row => row.status), ["accepted", "withdrawn"]);
  assert.deepEqual(swap.postingDates.map(row => row.swap_date), ["2026-12-30", "2026-12-31", "2027-01-01"]);
  assert.deepEqual(swap.applicationDates.map(row => row.swap_date), ["2026-12-22", "2027-02-01", "2026-12-23"]);
  await db.exec(`
    reset role;
    insert into mutual_shift_postings (id, owner_employee_id, owner_schedule_id, status, month_key)
      select 'post-' || n, 'e', 'home', 'open', '2029-01' from generate_series(1, 1001) n;
    insert into mutual_shift_posting_dates (posting_id, swap_date, shift_kind)
      select id, '2029-01-01', 'DAY' from mutual_shift_postings where month_key = '2029-01';
    set role service_role;
  `);
  assert.equal((await ids("worker", null, null, 2029)).length, 1001);
});
