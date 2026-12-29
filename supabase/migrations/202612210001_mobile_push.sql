-- Push is opt-in per signed-in device. Revoking a session removes its device
-- and its queued deliveries. A replacement token gets a new registration ID.
create table public.mobile_push_devices (
  id uuid primary key default gen_random_uuid(),
  session_hash text not null unique references public.mobile_sessions(token_hash) on delete cascade,
  employee_id text not null references public.employees(id) on delete cascade,
  expo_token text not null unique check (length(expo_token) between 16 and 256),
  registered_at timestamptz not null default now()
);
create index mobile_push_employee_idx on public.mobile_push_devices(employee_id);

create table public.mobile_push_jobs (
  id uuid primary key default gen_random_uuid(),
  device_id uuid not null references public.mobile_push_devices(id) on delete cascade,
  notification_id text not null references public.notifications(id) on delete cascade,
  unique (device_id, notification_id),
  created_at timestamptz not null default now(),
  next_attempt timestamptz not null default now(),
  attempts integer not null default 0,
  lease uuid,
  ticket text
);
create index mobile_push_due_idx on public.mobile_push_jobs(next_attempt);
create index mobile_push_notice_idx on public.mobile_push_jobs(notification_id);

alter table public.mobile_push_devices enable row level security;
alter table public.mobile_push_jobs enable row level security;
revoke all on public.mobile_push_devices, public.mobile_push_jobs from public, anon, authenticated;
grant select, insert, update, delete on public.mobile_push_devices, public.mobile_push_jobs to service_role;

create function public.register_mobile_push(p_session text, p_token text)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  employee text;
begin
  select p.employee_id into employee
  from public.mobile_sessions s join public.profiles p on p.id = s.user_id
  where s.token_hash = p_session and s.expires_at > now();
  if employee is null then return false; end if;

  -- A refresh must not discard queued messages. An account switch or token
  -- rotation, on the other hand, must never inherit another device's queue.
  delete from public.mobile_push_devices d
  where (d.session_hash = p_session or d.expo_token = p_token)
    and (d.session_hash <> p_session or d.employee_id <> employee or d.expo_token <> p_token);
  insert into public.mobile_push_devices(session_hash, employee_id, expo_token)
  values (p_session, employee, p_token) on conflict (session_hash) do nothing;
  return true;
end;
$$;

-- Only backend-created inbox inserts enqueue pushes. Updates (including email
-- stamps, read state and repeated overtime upserts) never send a second alert.
create function public.enqueue_mobile_push()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if current_user <> 'service_role' or new.type not in
    ('overtime_posted', 'overtime_removed', 'schedule_loan', 'mutual_approval')
    or new.dismissed_at is not null or new.resolved_at is not null or new.read_at is not null
  then return new; end if;
  insert into public.mobile_push_jobs(device_id, notification_id)
  select d.id, new.id from public.mobile_push_devices d
  join public.mobile_sessions s on s.token_hash = d.session_hash
  where d.employee_id = new.recipient_employee_id and s.expires_at > now()
  on conflict do nothing;
  return new;
end;
$$;
create trigger mobile_push_on_insert after insert on public.notifications
for each row execute function public.enqueue_mobile_push();

-- Claim at most one Expo batch. Check the live account, organization and
-- notice again after any delay, not just when the job was enqueued.
create function public.claim_mobile_push()
returns table (job_id uuid, lease_id uuid, expo_token text, kind text, ticket_id text, attempt integer)
language plpgsql security invoker set search_path = '' as $$
begin
  delete from public.mobile_push_devices d using public.mobile_sessions s, public.profiles p
  where d.session_hash = s.token_hash and p.id = s.user_id
    and (s.expires_at <= now() or p.employee_id is distinct from d.employee_id);

  delete from public.mobile_push_jobs j
  where j.next_attempt <= now() and (
    j.created_at < now() - interval '23 hours' or
    (j.ticket is null and (j.created_at < now() - interval '1 hour' or j.attempts >= 5 or not exists (
      select 1 from public.mobile_push_devices d
      join public.mobile_sessions s on s.token_hash = d.session_hash
      join public.profiles p on p.id = s.user_id
      join public.notifications n on n.recipient_employee_id = p.employee_id
      where d.id = j.device_id and n.id = j.notification_id
        and n.read_at is null and n.dismissed_at is null and n.resolved_at is null
        and p.company_id = n.company_id and
          (p.role = 'admin' or (p.site_id = n.site_id and p.business_area_id = n.business_area_id))
    )))
  );

  return query
  with due as (
    select j.id from public.mobile_push_jobs j
    where j.next_attempt <= now()
    order by j.next_attempt, j.id limit 100 for update skip locked
  ), claimed as (
    update public.mobile_push_jobs j set lease = gen_random_uuid(),
      attempts = j.attempts + 1, next_attempt = now() + interval '2 minutes'
    from due where due.id = j.id returning j.*
  )
  select c.id, c.lease, d.expo_token, n.type, c.ticket, c.attempts
  from claimed c join public.mobile_push_devices d on d.id = c.device_id
  join public.notifications n on n.id = c.notification_id;
end;
$$;

-- A late response cannot acknowledge a newer lease or unregister a rotated
-- token. A pending receipt is polled, never resent as another push.
create function public.finish_mobile_push(p_results jsonb)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  result record;
  device uuid;
begin
  for result in select * from jsonb_to_recordset(p_results)
    as r(job_id uuid, lease_id uuid, outcome text, ticket_id text)
  loop
    select j.device_id into device from public.mobile_push_jobs j
      where j.id = result.job_id and j.lease = result.lease_id for update;
    if not found then continue; end if;
    case result.outcome
      when 'unregistered' then
        delete from public.mobile_push_devices where id = device;
      when 'done', 'failed' then
        delete from public.mobile_push_jobs where id = result.job_id;
      when 'receipt' then
        update public.mobile_push_jobs set lease = null, ticket = result.ticket_id,
          attempts = 0, next_attempt = now() + interval '15 minutes'
          where id = result.job_id and result.ticket_id is not null;
      when 'retry' then
        update public.mobile_push_jobs set lease = null,
          next_attempt = now() + case when ticket is not null then interval '15 minutes'
            else interval '30 seconds' * power(2, least(attempts, 5)) end
          where id = result.job_id;
    end case;
  end loop;
end;
$$;

revoke all on function public.enqueue_mobile_push(), public.register_mobile_push(text,text),
  public.claim_mobile_push(), public.finish_mobile_push(jsonb) from public, anon, authenticated;
grant execute on function public.register_mobile_push(text,text), public.claim_mobile_push(),
  public.finish_mobile_push(jsonb) to service_role;
