-- Isolated PostgreSQL regression check. Run on a disposable database only.
-- The runner supplies a minimal schema, applies the migration, then runs this
-- as the same database role used for server-side application writes.
set role service_role;
do $$
declare
  device_a text := 'ExponentPushToken[fixture-a]';
  device_b text := 'ExpoPushToken[fixture-b]';
  a text := repeat('a', 64);
  b text := repeat('b', 64);
  job record;
  receipt record;
begin
  assert not has_table_privilege('anon', 'public.mobile_push_devices', 'SELECT');
  assert not has_table_privilege('authenticated', 'public.mobile_push_jobs', 'SELECT');
  assert not has_function_privilege('authenticated', 'public.claim_mobile_push()', 'EXECUTE');
  assert not has_function_privilege('anon', 'public.register_mobile_push(text,text)', 'EXECUTE');
  insert into public.notifications(id) values ('old');
  assert not public.register_mobile_push('missing', device_a);
  assert public.register_mobile_push(a, device_a);
  assert not exists (select from public.claim_mobile_push());

  insert into public.notifications(id) values ('one'), ('read'), ('dismissed'), ('resolved');
  insert into public.notifications(id, company_id) values ('other-company', 'elsewhere');
  insert into public.notifications(id, site_id) values ('other-site', 'elsewhere');
  insert into public.notifications(id, business_area_id) values ('other-area', 'elsewhere');
  insert into public.notifications(id, recipient_employee_id) values ('other-recipient', 'e2');
  update public.notifications set read_at = now() where id = 'read';
  update public.notifications set dismissed_at = now() where id = 'dismissed';
  update public.notifications set resolved_at = now() where id = 'resolved';
  update public.notifications set type = type where id = 'one';
  assert public.register_mobile_push(a, device_a);
  select * into strict job from public.claim_mobile_push();
  assert job.expo_token = device_a and job.attempt = 1;
  assert not exists (select from public.claim_mobile_push());
  perform public.finish_mobile_push(jsonb_build_array(to_jsonb(job) || '{"outcome":"retry"}'::jsonb));
  assert not exists (select from public.claim_mobile_push());
  update public.mobile_push_jobs set next_attempt = now();
  select * into strict receipt from public.claim_mobile_push();
  assert receipt.attempt = 2 and receipt.lease_id <> job.lease_id;
  perform public.finish_mobile_push(jsonb_build_array(to_jsonb(job) || '{"outcome":"unregistered"}'::jsonb));
  assert exists (select from public.mobile_push_devices);
  perform public.finish_mobile_push(jsonb_build_array(to_jsonb(receipt) || '{"outcome":"receipt","ticket_id":"ticket"}'::jsonb));
  assert not exists (select from public.claim_mobile_push());
  update public.mobile_push_jobs set next_attempt = now();
  select * into strict receipt from public.claim_mobile_push();
  assert receipt.ticket_id = 'ticket';
  perform public.finish_mobile_push(jsonb_build_array(to_jsonb(receipt) || '{"outcome":"done"}'::jsonb));
  assert not exists (select from public.mobile_push_jobs);

  insert into public.notifications(id) values ('rotate');
  assert public.register_mobile_push(a, device_b);
  assert not exists (select from public.mobile_push_jobs);
  assert public.register_mobile_push(b, device_b);
  assert not exists (select from public.mobile_push_devices where session_hash = a);
  insert into public.notifications(id, recipient_employee_id) values ('expired-device', 'e2');
  select * into strict job from public.claim_mobile_push();
  perform public.finish_mobile_push(jsonb_build_array(to_jsonb(job) || '{"outcome":"unregistered"}'::jsonb));
  assert not exists (select from public.mobile_push_devices);
  assert public.register_mobile_push(b, device_b);
  insert into public.notifications(id, recipient_employee_id) values ('signout', 'e2');
  delete from public.mobile_sessions where token_hash = b;
  assert not exists (select from public.mobile_push_devices);
  assert not exists (select from public.mobile_push_jobs);
  assert public.register_mobile_push(a, device_a);
  insert into public.notifications(id) values ('expiry');
end;
$$;
reset role;

-- Capture the real scheduled SQL and execute it without a network connection.
create schema cron;
create schema net;
create schema vault;
create table vault.decrypted_secrets(name text, decrypted_secret text);
create table cron.tasks(name text primary key, cadence text, command text);
create function cron.schedule(text, text, text) returns void language sql as $$
  insert into cron.tasks values ($1, $2, $3);
$$;
create table net.calls(url text, headers jsonb);
create function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds int)
returns void language sql as $$
  insert into net.calls values ($1, $2);
$$;
update public.mobile_sessions set expires_at = now() - interval '1 minute';
set role service_role;
do $$
begin
  assert not exists (select from public.claim_mobile_push());
  assert not exists (select from public.mobile_push_devices);
end;
$$;
reset role;
