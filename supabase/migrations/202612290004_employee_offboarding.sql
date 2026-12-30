-- Requires the invitation-only migration. No existing employee is archived here.
begin;

-- The function owner must be able to revoke Auth access in the same
-- transaction. Do not grant the service API direct access to auth tables.
do $$
begin
  if not (has_column_privilege('auth.users','id','select')
    and has_column_privilege('auth.users','banned_until','update')
    and has_table_privilege('auth.sessions','select')
    and has_table_privilege('auth.sessions','delete')) then
    raise exception 'The migration owner cannot revoke Auth access. Check auth.users and auth.sessions permissions.';
  end if;
end;
$$;

alter table public.employees add column offboarded_at timestamptz;
alter table public.employees add constraint archived_employees_inactive
  check (offboarded_at is null or not is_active);

-- Retain the historical address without preventing a future rehire. A new
-- employee never inherits a previous login, invite or cookie for this email.
drop index public.employees_email_unique_idx;
create unique index employees_email_unique_idx on public.employees (lower(btrim(email)))
  where offboarded_at is null and email is not null and btrim(email) <> '';

-- A stale Personnel upsert must not re-enable a former employee. Keep the
-- linked record even if an old app version attempts a hard delete.
create function public.protect_employee_archive()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' or old.offboarded_at is not null then
    raise exception 'Use the employee offboarding workflow';
  end if;
  return new;
end;
$$;
create trigger protect_employee_archive before delete or update on public.employees
  for each row execute function public.protect_employee_archive();

-- Bind refreshed web sessions to the original login, not to a reusable email.
create function public.get_workspace_session_v2(
  p_profile uuid, p_email text, p_active_site_id text, p_active_business_area_id text
)
returns table (
  email text, display_name text, role text, employee_id text,
  schedule_id text, schedule_name text, company_id text, company_name text,
  site_id text, site_name text, business_area_id text, business_area_name text
)
language sql stable security invoker set search_path = '' as $$
  select s.* from public.get_workspace_session_v1(p_email, p_active_site_id, p_active_business_area_id) s
  join public.profiles p on p.id = p_profile and p.email = s.email;
$$;
revoke all on function public.get_workspace_session_v2(uuid,text,text,text) from public, anon, authenticated;
grant execute on function public.get_workspace_session_v2(uuid,text,text,text) to service_role;

-- Supabase JWTs may outlive revoked sessions. Require a live identity as
-- well as each existing table policy; service-role loaders check scope separately.
create function public.has_live_workspace_session()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.profiles p
    join auth.sessions s on s.user_id = p.id and s.id::text = (auth.jwt() ->> 'session_id')
    left join public.employees e on e.id = p.employee_id and e.is_active
      and (e.company_id,e.site_id,e.business_area_id) = (p.company_id,p.site_id,p.business_area_id)
    where p.id = auth.uid() and (e.id is not null or (p.employee_id is null and p.role = 'admin'))
  );
$$;
revoke all on function public.has_live_workspace_session() from public, anon;
grant execute on function public.has_live_workspace_session() to authenticated;
do $$
declare
  rel text;
begin
  foreach rel in array array[
    'profiles','employees','companies','sites','business_areas','production_units',
    'schedules','competencies','time_codes','employee_competencies','schedule_assignments',
    'completed_sets','schedule_competencies','schedule_employee_order','user_schedule_pins',
    'overtime_claims','manual_overtime_postings','notifications','sub_schedules',
    'sub_schedule_competencies','sub_schedule_members','sub_schedule_assignments',
    'mutual_shift_postings','mutual_shift_posting_dates','mutual_shift_applications',
    'mutual_shift_application_dates','mutual_settings'
  ] loop
    if to_regclass('public.' || rel) is not null then
      execute format('alter table public.%I enable row level security', rel);
      execute format('create policy require_live_workspace_session on public.%I as restrictive
        for all to authenticated using ((select public.has_live_workspace_session()))
        with check ((select public.has_live_workspace_session()))', rel);
    end if;
  end loop;
end;
$$;

-- Reject writes from a board that was open before removal. The shared lock
-- serializes these inserts with the archive's employee lock.
create function public.require_current_employee()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.employee_id is not null then
    perform 1 from public.employees where id = new.employee_id and is_active for share;
    if not found then raise exception 'Employee is no longer active'; end if;
  end if;
  return new;
end;
$$;
create trigger current_employee before insert or update on public.schedule_assignments
  for each row execute function public.require_current_employee();
create trigger current_employee before insert or update on public.sub_schedule_assignments
  for each row execute function public.require_current_employee();
create trigger current_employee before insert or update on public.overtime_claims
  for each row execute function public.require_current_employee();
create trigger current_employee before insert or update on public.sub_schedule_members
  for each row execute function public.require_current_employee();
create trigger current_employee before insert or update on public.schedule_employee_order
  for each row execute function public.require_current_employee();
create trigger current_employee before insert or update of employee_id, role on public.profiles
  for each row execute function public.require_current_employee();
create trigger current_employee before insert on public.account_invites
  for each row execute function public.require_current_employee();
revoke all on function public.require_current_employee() from public, anon, authenticated;

create function public.offboard_employee_v1(
  p_actor uuid, p_employee text, p_company text, p_site text, p_area text
) returns text[] language plpgsql security definer set search_path = '' as $$
declare
  actor public.profiles%rowtype;
  person public.employees%rowtype;
  cutoff date := (now() at time zone 'America/Edmonton')::date;
  logins uuid[];
  months text[];
  mutuals text[];
begin
  select * into actor from public.profiles
    where id = p_actor and company_id = p_company and role in ('admin','leader')
      and employee_id is distinct from p_employee for share;
  if not found or (actor.employee_id is null and actor.role <> 'admin')
    or (actor.employee_id is not null and not exists (
      select 1 from public.employees where id = actor.employee_id and is_active
        and (company_id,site_id,business_area_id) = (actor.company_id,actor.site_id,actor.business_area_id)
    )) then raise insufficient_privilege; end if;

  select * into person from public.employees
    where id = p_employee and is_active and company_id = actor.company_id
      and (p_site is null or site_id = p_site)
      and (p_area is null or business_area_id = p_area)
      and (actor.role = 'admin' or (site_id = actor.site_id and business_area_id = actor.business_area_id))
    for update;
  if not found then raise insufficient_privilege; end if;

  perform 1 from public.profiles where employee_id = person.id order by id for update;
  if exists (
    select 1 from public.profiles where employee_id = person.id and
      ((company_id,site_id,business_area_id) is distinct from (person.company_id,person.site_id,person.business_area_id)
       or (actor.role = 'leader' and role <> 'worker') or id = actor.id)
  ) then raise insufficient_privilege; end if;
  select array(select id from public.profiles where employee_id = person.id) into logins;

  -- Keep every profile linked, especially admins: unlinking one would grant
  -- standalone access. Delete sessions, not the login or its audit references.
  update public.employees set is_active = false, offboarded_at = now() where id = person.id;
  update public.account_invites set expires_at = least(expires_at,now()),
    signup_user_id = null, verification_hash = null
    where used_at is null and company_id = person.company_id
      and (employee_id = person.id or created_by_profile_id = any(logins)
        or (site_id = person.site_id and business_area_id = person.business_area_id
          and lower(btrim(email)) = lower(btrim(person.email))));
  update auth.users set banned_until = '9999-12-31 00:00:00+00' where id = any(logins);
  delete from public.mobile_sessions where user_id = any(logins);
  delete from auth.sessions where user_id = any(logins);

  select array(
    select p.id from public.mutual_shift_postings p
    left join public.mutual_shift_applications a on a.id = p.accepted_application_id and a.posting_id = p.id
    where (p.company_id,p.site_id,p.business_area_id) = (person.company_id,person.site_id,person.business_area_id)
      and (p.owner_employee_id = person.id or a.applicant_employee_id = person.id)
      and p.status in ('open','pending_leader_approval','accepted') and (
        exists (select 1 from public.mutual_shift_posting_dates where posting_id = p.id and swap_date >= cutoff)
        or exists (select 1 from public.mutual_shift_application_dates where application_id = a.id and swap_date >= cutoff)
      ) for update of p
  ) into mutuals;
  update public.mutual_shift_postings set status = 'cancelled' where id = any(mutuals);
  update public.mutual_shift_applications a set status = 'withdrawn'
    where a.status = 'open' and (a.posting_id = any(mutuals) or (a.applicant_employee_id = person.id and (
      exists (select 1 from public.mutual_shift_posting_dates where posting_id = a.posting_id and swap_date >= cutoff)
      or exists (select 1 from public.mutual_shift_application_dates where application_id = a.id and swap_date >= cutoff)
    )));
  update public.notifications n set resolved_at = now()
    where n.type = 'mutual_approval' and n.resolved_at is null
      and exists (select 1 from unnest(mutuals) as pending(posting_id)
        where starts_with(n.id, 'notification-mutual_approval-' || pending.posting_id || '-'));

  select array(select distinct to_char(d,'YYYY-MM') from (
    select assignment_date d from public.schedule_assignments where employee_id = person.id
    union all select assignment_date from public.sub_schedule_assignments where employee_id = person.id
    union all select assignment_date from public.overtime_claims where employee_id = person.id
  ) work where d >= cutoff) into months;

  -- Restore the partner's original cell, not the absent worker's assignments.
  update public.schedule_assignments set
    competency_id = substring(notes from '[|]origc:([^|]+)'),
    time_code_id = substring(notes from '[|]origt:([^|]+)'), notes = null
  where assignment_date >= cutoff and employee_id <> person.id
    and (company_id,site_id,business_area_id) = (person.company_id,person.site_id,person.business_area_id)
    and substring(notes from '^MUT[|]posting:([^|]+)') = any(mutuals)
    and substring(notes from '[|]partner:([^|]+)') = person.id
    and notes ~ '[|]orig[ct]:[^|]+';
  delete from public.schedule_assignments where assignment_date >= cutoff and (
    employee_id = person.id or (
      (company_id,site_id,business_area_id) = (person.company_id,person.site_id,person.business_area_id)
      and substring(notes from '^MUT[|]posting:([^|]+)') = any(mutuals)
      and substring(notes from '[|]partner:([^|]+)') = person.id
    ));

  -- The departing person may be the claimant or the regular worker who
  -- transferred to another post. Only the former releases an overtime claim.
  update public.schedule_assignments a set
    competency_id = substring(a.notes from '[|]orig:([^|]+)'), time_code_id = null, notes = null
    from public.overtime_claims c
    where c.employee_id = person.id and c.assignment_date >= cutoff
      and (a.schedule_id,a.assignment_date) = (c.schedule_id,c.assignment_date)
      and (a.company_id,a.site_id,a.business_area_id) = (person.company_id,person.site_id,person.business_area_id)
      and substring(a.notes from '^OT[|]claimant:([^|]+)') = person.id and a.notes ~ '[|]orig:[^|]+';
  update public.schedule_assignments a set notes = split_part(split_part(a.notes,'|coverage:',1),'|swap:',1)
    from public.overtime_claims c
    where c.assignment_date >= cutoff
      and (a.employee_id,a.schedule_id,a.assignment_date) = (c.employee_id,c.schedule_id,c.assignment_date)
      and (a.company_id,a.site_id,a.business_area_id) = (person.company_id,person.site_id,person.business_area_id)
      and substring(a.notes from '^OT[|]claimant:([^|]+)') = a.employee_id
      and substring(a.notes from '[|]swap:([^|]+)') = person.id;
  delete from public.sub_schedule_assignments where employee_id = person.id and assignment_date >= cutoff;
  delete from public.overtime_claims where employee_id = person.id and assignment_date >= cutoff;
  delete from public.sub_schedule_members where employee_id = person.id;
  delete from public.schedule_employee_order where employee_id = person.id;
  return months;
end;
$$;
revoke all on function public.offboard_employee_v1(uuid,text,text,text,text) from public, anon, authenticated;
grant execute on function public.offboard_employee_v1(uuid,text,text,text,text) to service_role;

notify pgrst, 'reload schema';
commit;
