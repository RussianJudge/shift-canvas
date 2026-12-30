// Run with node tests/performance/offboarding-db.mjs /path/to/pglite-prefix
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const { PGlite } = createRequire(resolve(process.argv[2] ?? ".", "package.json"))("@electric-sql/pglite");
const db = new PGlite();
const rows = async (sql, params) => (await db.query(sql, params)).rows;
const scalar = async (sql, params) => Object.values((await rows(sql, params))[0])[0];
const admin = randomUUID();
const worker = randomUUID();
const duplicate = randomUUID();
const leader = randomUUID();
try {
  await db.exec(`
    create role service_role bypassrls;
    create role anon;
    create role authenticated;
    create schema auth;
    create table auth.users(id uuid primary key, email text unique, raw_user_meta_data jsonb, banned_until timestamptz);
    create table auth.sessions(id uuid primary key, user_id uuid references auth.users(id) on delete cascade);
    create function auth.jwt() returns jsonb language sql stable as
      $$ select current_setting('request.jwt.claims',true)::jsonb $$;
    create function auth.uid() returns uuid language sql stable as $$ select (auth.jwt()->>'sub')::uuid $$;
    grant usage on schema auth to authenticated;
  `);
  const migration = "202612290004_employee_offboarding.sql";
  for (const file of (await readdir("supabase/migrations")).sort()) {
    if (file === migration) break;
    if (!file.endsWith(".sql")) continue;
    // The baseline already includes the later competency unit removal.
    if (file.startsWith("202603300005")) {
      await db.exec("alter table competencies drop constraint competencies_code_key, add column unit_id text");
    }
    try {
      await db.exec(await readFile("supabase/migrations/" + file, "utf8"));
    } catch (error) {
      throw new Error(file + ": " + error.message + " at " + error.position);
    }
  }
  const scope = "'company-suncor','site-mildred-lake','business-area-sgd'";
  const session = randomUUID();
  await db.exec(`
    set time zone 'America/Edmonton';
    alter table auth.users disable trigger on_auth_user_created;
    insert into auth.users(id,email) values ('${admin}','admin@example.test'), ('${leader}','leader@example.test'),
      ('${duplicate}','other@example.test');
    alter table auth.users enable trigger on_auth_user_created;
    insert into profiles(id,email,role,employee_id,company_id,site_id,business_area_id) values
      ('${admin}','admin@example.test','admin',null,${scope}),
      ('${leader}','leader@example.test','leader','emp-noah',${scope});
    update employees set email = 'worker@example.test' where id = 'emp-ava';
    insert into account_invites(token_hash,email,role,employee_id,created_by_profile_id,verification_hash,
      signup_user_id,company_id,site_id,business_area_id) values
      ('used','worker@example.test','worker','emp-ava','${admin}','hash','${worker}',${scope});
    insert into auth.users(id,email) values ('${worker}','worker@example.test');
    insert into profiles(id,email,role,employee_id,company_id,site_id,business_area_id)
      values ('${duplicate}','other@example.test','admin','emp-ava',${scope});
    insert into account_invites(token_hash,email,role,employee_id,created_by_profile_id,verification_hash,
      signup_user_id,company_id,site_id,business_area_id) values
      ('pending','worker@example.test','worker','emp-ava','${admin}','hash',gen_random_uuid(),${scope}),
      ('sent','more@example.test','worker','emp-jules','${duplicate}','hash',gen_random_uuid(),${scope}),
      ('keep','keep@example.test','worker','emp-mika','${admin}','hash',gen_random_uuid(),${scope});
    insert into auth.sessions values ('${session}','${worker}'),(gen_random_uuid(),'${duplicate}'),(gen_random_uuid(),'${leader}');
    insert into mobile_sessions select repeat('a',64),user_id,id,now()+interval '1 day' from auth.sessions where user_id='${worker}';
    insert into mobile_push_devices(session_hash,employee_id,expo_token) values(repeat('a',64),'emp-ava',repeat('a',32));
    select set_config('request.jwt.claims','{"sub":"${worker}","session_id":"${session}"}',false);
    grant select on public.notifications to authenticated;
    insert into notifications(id,recipient_employee_id,type,title,body,company_id,site_id,business_area_id)
      values ('notification-mutual_approval-swap-1-emp-noah','emp-noah','mutual_approval','test','test',${scope});
    insert into mutual_shift_postings(id,owner_employee_id,owner_schedule_id,status,month_key,accepted_application_id,
      company_id,site_id,business_area_id) values
      ('swap-1','emp-noah','schedule-601','accepted','2026-01','applied',${scope}),
      ('past','emp-ava','schedule-601','accepted','2026-01',null,${scope});
    insert into mutual_shift_posting_dates(posting_id,swap_date,shift_kind,company_id,site_id,business_area_id)
      values ('swap-1',current_date + 1,'DAY',${scope}),('past',current_date - 1,'DAY',${scope});
    insert into mutual_shift_applications(id,posting_id,applicant_employee_id,applicant_schedule_id,status,
      company_id,site_id,business_area_id) values ('applied','swap-1','emp-ava','schedule-601','accepted',${scope});
    insert into overtime_claims(id,schedule_id,employee_id,competency_id,assignment_date,company_id,site_id,business_area_id)
      select 'ot-'||d, 'schedule-601','emp-ava','comp-post-1',current_date+d,${scope} from generate_series(-1,0) d
      union all select 'other-claim','schedule-601','emp-noah','comp-post-1',current_date+3,${scope};
    insert into schedule_assignments(employee_id,schedule_id,assignment_date,competency_id,shift_kind,notes,
      company_id,site_id,business_area_id) values
      ('emp-ava','schedule-601',current_date-1,'comp-post-1','DAY','past',${scope}),
      ('emp-ava','schedule-601',current_date,'comp-post-1','DAY','OT|claimant:emp-ava|claim:comp-post-1|coverage:comp-post-11|swap:emp-noah',${scope}),
      ('emp-noah','schedule-601',current_date,'comp-post-11','DAY','OT|claimant:emp-ava|claim:comp-post-1|coverage:comp-post-11|swap:emp-noah|orig:comp-post-1',${scope}),
      ('emp-noah','schedule-601',current_date+3,'comp-post-1','DAY','OT|claimant:emp-noah|claim:comp-post-1|coverage:comp-post-11|swap:emp-ava',${scope}),
      ('emp-ava','schedule-601',current_date+3,'comp-post-11','DAY','OT|claimant:emp-noah|claim:comp-post-1|coverage:comp-post-11|swap:emp-ava|orig:comp-post-1',${scope}),
      ('emp-noah','schedule-601',current_date+1,'comp-post-11','DAY','MUT|posting:swap-1|target:home|partner:emp-ava|origc:comp-post-1',${scope}),
      ('emp-ava','schedule-601',current_date+1,'comp-post-11','DAY','MUT|posting:swap-1|target:away|partner:emp-noah',${scope}),
      ('emp-ava','schedule-601',current_date+40,'comp-post-1','DAY','future',${scope});
    insert into sub_schedules(id,name,summary_time_code_id,company_id,site_id,business_area_id)
      select 'sub-test','test',id,${scope} from time_codes limit 1;
    insert into sub_schedule_members(sub_schedule_id,employee_id,company_id,site_id,business_area_id)
      values('sub-test','emp-ava',${scope});
    insert into sub_schedule_assignments(id,sub_schedule_id,employee_id,assignment_date,competency_id,company_id,site_id,business_area_id)
      select 'sub-'||d,'sub-test','emp-ava',current_date+d,'comp-post-1',${scope} from generate_series(-2,2,4) d;
    insert into schedule_employee_order(schedule_id,employee_id,company_id,site_id,business_area_id)
      values ('schedule-601','emp-ava',${scope});
  `);
  // Before the fix, ON DELETE SET NULL violates the employee requirement
  // even for a used invitation. Earlier assignment deletes were separate calls.
  await assert.rejects(db.exec("delete from employees where id='emp-ava'"), /account_invites_check/);
  await db.exec(await readFile("supabase/migrations/" + migration, "utf8"));
  const remove = (actor = admin, person = "emp-ava", site = null) =>
    scalar("select public.offboard_employee_v1($1,$2,'company-suncor',$3,null)", [actor, person, site]);
  const login = (id = worker) =>
    scalar("select exists(select from get_workspace_session_v2($1,'worker@example.test',null,null))", [id]);
  const denied = error => error.code === "42501";
  assert.equal(await login(), true);
  assert.equal(await login(randomUUID()), false);
  assert.equal(await scalar("select has_live_workspace_session()"), true);
  await db.exec("set role authenticated");
  assert.equal(await scalar("select count(*) from notifications"), 1);
  await assert.rejects(remove(), denied);
  await db.exec("reset role");
  await assert.rejects(remove(worker, "emp-noah"), denied);
  await assert.rejects(remove(leader), denied); // worker also has an admin login
  await assert.rejects(remove(duplicate), denied); // self
  await assert.rejects(remove(admin, "emp-ava", "wrong-site"), denied);

  await db.exec(`
    create function fail_cleanup() returns trigger language plpgsql as $$
      begin raise exception 'Simulated cleanup failure'; end $$;
    create trigger fail_cleanup before delete on sub_schedule_members for each row execute function fail_cleanup();
  `);
  await assert.rejects(remove(), /Simulated cleanup failure/);
  assert.equal(await login(), true);
  assert.equal(await scalar("select count(*) from mobile_sessions"), 1);
  assert.equal(await scalar("select count(*) from auth.users where banned_until is not null"), 0);
  assert.equal(await scalar("select count(*) from account_invites where used_at is null and expires_at > now()"), 3);
  assert.equal(await scalar("select count(*) from overtime_claims where employee_id='emp-ava'"), 2);
  await db.exec("drop trigger fail_cleanup on sub_schedule_members");

  await db.exec("set role service_role");
  const months = await remove();
  await db.exec("reset role");
  assert.deepEqual(months.sort(), (await rows("select distinct to_char(current_date+d,'YYYY-MM') as month from unnest(array[0,1,2,3,40]) d order by month")).map(r => r.month));
  assert.equal(await login(), false);
  assert.equal(await scalar("select has_live_workspace_session()"), false);
  await db.exec("set role authenticated");
  assert.equal(await scalar("select count(*) from notifications"), 0);
  await db.exec("reset role");
  assert.equal(await scalar("select count(*) from profiles where employee_id='emp-ava'"), 2);
  assert.equal(await scalar("select count(*) from auth.users where banned_until > now()"), 2);
  assert.deepEqual(await rows("select user_id from auth.sessions"), [{user_id:leader}]);
  assert.equal(await scalar("select count(*) from mobile_push_devices"), 0);
  assert.equal(await scalar("select count(*) from mobile_sessions"), 0);
  assert.equal(await scalar("select count(*) from account_invites where used_at is not null"), 1);
  assert.equal(await scalar("select count(*) from account_invites where token_hash in ('pending','sent') and expires_at <= now() and signup_user_id is null and verification_hash is null"), 2);
  assert.equal(await scalar("select expires_at > now() from account_invites where token_hash='keep'"), true);
  for (const table of ["schedule_assignments","sub_schedule_assignments","overtime_claims"]) {
    assert.equal(await scalar(`select count(*) from ${table} where employee_id='emp-ava' and assignment_date >= current_date`), 0);
    assert.ok(await scalar(`select count(*) from ${table} where employee_id='emp-ava' and assignment_date < current_date`));
  }
  assert.equal(await scalar("select count(*) from schedule_assignments where employee_id='emp-noah' and assignment_date between current_date and current_date+1 and notes is null and competency_id='comp-post-1'"), 2);
  assert.equal(await scalar("select notes from schedule_assignments where employee_id='emp-noah' and assignment_date=current_date+3"), "OT|claimant:emp-noah|claim:comp-post-1");
  assert.equal(await scalar("select count(*) from overtime_claims where id='other-claim'"), 1);
  assert.equal(await scalar("select status from mutual_shift_postings where id='swap-1'"), "cancelled");
  assert.equal(await scalar("select status from mutual_shift_postings where id='past'"), "accepted");
  assert.equal(await scalar("select resolved_at is not null from notifications"), true);
  assert.equal(await scalar("select count(*) from sub_schedule_members where employee_id='emp-ava'"), 0);
  assert.equal(await scalar("select count(*) from schedule_employee_order where employee_id='emp-ava'"), 0);
  await assert.rejects(remove(), denied);
  await assert.rejects(remove(duplicate,"emp-noah"), denied);
  await assert.rejects(db.exec("update employees set is_active=true where id='emp-ava'"), /offboarding workflow/);
  await assert.rejects(db.exec("delete from employees where id='emp-ava'"), /offboarding workflow/);
  await assert.rejects(db.exec(`insert into sub_schedule_members(sub_schedule_id,employee_id,company_id,site_id,business_area_id)
    values('sub-test','emp-ava',${scope})`), /no longer active/);
  await remove(leader, "emp-mika"); // a worker with only a pending invitation
  await db.query("delete from auth.users where id=$1", [worker]); // separate admin deletion
  assert.equal(await scalar("select count(*) from profiles where id=$1",[worker]), 0);
  assert.equal(await scalar("select count(*) from account_invites where token_hash='used' and used_at is not null"), 1);
  assert.equal(await scalar("select count(*) from schedule_assignments where notes='past'"), 1);
  await db.exec("update employees set email='worker@example.test' where id='emp-jules'");
  await assert.rejects(db.exec("update employees set email='worker@example.test' where id='emp-noah'"), /employees_email_unique_idx/);
  console.log("Employee offboarding database checks passed.");
} catch (error) {
  console.error(error.message, error.detail ?? "", error.where ?? "", error.stack?.split("\n").slice(1,3));
  process.exitCode = 1;
} finally {
  await db.close();
}
