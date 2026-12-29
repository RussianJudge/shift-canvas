// Use an isolated PGlite install to run the migration, never a production DB.
// node tests/performance/mobile-push-db.mjs /path/to/temporary/npm/prefix
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const { PGlite } = createRequire(resolve(process.argv[2] ?? ".", "package.json"))("@electric-sql/pglite");
const pg = new PGlite();
try {
  await pg.exec(`
    create role service_role bypassrls;
    create role authenticated;
    create role anon;
    create table public.employees (id text primary key);
    create table public.profiles (id uuid primary key, role text default 'worker',
      employee_id text, company_id text default 'c', site_id text default 's', business_area_id text default 'b');
    create schema auth;
    create table auth.sessions(id uuid primary key);
    create table public.notifications (
      id text primary key, recipient_employee_id text default 'e1', type text default 'overtime_posted',
      read_at timestamptz, dismissed_at timestamptz, resolved_at timestamptz,
      company_id text default 'c', site_id text default 's', business_area_id text default 'b'
    );
    grant select, insert, update on public.notifications to service_role;
    grant select on public.profiles to service_role;
    insert into public.employees values ('e1'), ('e2');
    insert into public.profiles(id, employee_id) values (gen_random_uuid(), 'e1'), (gen_random_uuid(), 'e2');
    insert into auth.sessions select id from public.profiles;
  `);
  await pg.exec(await readFile("supabase/migrations/202612160001_mobile_sessions.sql", "utf8"));
  await pg.exec(`
    insert into public.mobile_sessions
    select repeat(case employee_id when 'e1' then 'a' else 'b' end, 64), id, id, now() + interval '1 hour'
    from public.profiles;
  `);
  await pg.exec(await readFile("supabase/migrations/202612210001_mobile_push.sql", "utf8"));
  await pg.exec(await readFile("tests/performance/mobile-push.sql", "utf8"));
  await pg.exec(await readFile("supabase/setup/mobile-push-cron.sql", "utf8"));
  await pg.exec(`
    do $$
    declare
      dispatch text := (select command from cron.tasks where name = 'schwifty-mobile-push');
    begin
      insert into vault.decrypted_secrets values ('schwifty_push_secret', 'fixture');
      execute dispatch;
      assert not exists (select from net.calls);
      update public.mobile_sessions set expires_at = now() + interval '1 day';
      set local role service_role;
      assert public.register_mobile_push(repeat('a', 64), 'ExpoPushToken[cron-fixture]');
      insert into public.notifications(id) values ('cron');
      reset role;
      execute dispatch;
      assert (select count(*) = 1 from net.calls
        where url = 'https://getschwifty.app/api/internal/mobile-push'
        and headers ->> 'Authorization' = 'Bearer fixture');
      update public.mobile_sessions set expires_at = now() - interval '1 minute';
      execute (select command from cron.tasks where name = 'schwifty-expired-push-devices');
      assert not exists (select from public.mobile_push_devices);
      assert not exists (select from public.mobile_push_jobs);
    end;
    $$;
  `);
  console.log("Mobile push migration and lifecycle checks passed.");
} catch (error) {
  console.error(error.message, error.where ?? "", error.detail ?? "");
  process.exitCode = 1;
} finally {
  await pg.close();
}
