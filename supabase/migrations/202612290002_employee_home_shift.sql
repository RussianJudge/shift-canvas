-- Deploy the employee-based web and mobile session readers before running this.
-- Existing employee links and assignments are authoritative, including NULL.
begin;

create or replace function public.current_schedule_id()
returns text language sql stable security definer set search_path = '' as $$
  select e.schedule_id
  from public.profiles p
  join public.employees e on e.id = p.employee_id
    and e.company_id = p.company_id and e.site_id = p.site_id
    and e.business_area_id = p.business_area_id
  join public.schedules s on s.id = e.schedule_id
    and s.company_id = p.company_id and s.site_id = p.site_id
    and s.business_area_id = p.business_area_id
  where p.id = auth.uid()
$$;

-- Only the backend may supply identity and viewing context from a verified cookie.
create or replace function public.get_workspace_session_v1(
  p_email text,
  p_active_site_id text,
  p_active_business_area_id text
)
returns table (
  email text, display_name text, role text, employee_id text,
  schedule_id text, schedule_name text,
  company_id text, company_name text, site_id text, site_name text,
  business_area_id text, business_area_name text
)
language sql stable security invoker
set search_path = ''
as $$
  select p.email, p.display_name, p.role, p.employee_id,
         s.id, s.name, c.id, c.name, home.id, home.name, area.id, area.name
  from public.profiles p
  join public.companies c on c.id = p.company_id
  join public.sites home on home.id = p.site_id and home.company_id = c.id
  join public.business_areas area on area.id = p.business_area_id and area.site_id = home.id
  left join public.employees e on e.id = p.employee_id
    and e.company_id = c.id and e.site_id = home.id and e.business_area_id = area.id
  left join public.schedules s on s.id = e.schedule_id
    and s.company_id = c.id and s.site_id = home.id and s.business_area_id = area.id
  where p.email = p_email
    and (p.employee_id is null or e.id is not null)
    and (e.schedule_id is null or s.id is not null)
    and (
      p.role <> 'admin'
      or (p_active_site_id is null and p_active_business_area_id is null)
      or exists (
        select 1 from public.sites viewed
        where viewed.company_id = c.id and viewed.id = p_active_site_id
          and (p_active_business_area_id is null or exists (
            select 1 from public.business_areas selected
            where selected.site_id = viewed.id and selected.id = p_active_business_area_id
          ))
      )
    );
$$;

revoke all on function public.get_workspace_session_v1(text, text, text) from public, anon, authenticated;
grant execute on function public.get_workspace_session_v1(text, text, text) to service_role;

-- Link by the existing active employee match at signup. Invite roles are
-- assigned by the backend after it verifies the invite, not by auth metadata.
create or replace function public.handle_new_auth_user()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  person record;
  login_email text := lower(btrim(coalesce(new.email, '')));
begin
  select id, company_id, site_id, business_area_id, first_name, last_name
    into person
  from public.employees
  where is_active and login_email <> '' and lower(btrim(email)) = login_email
  limit 1;

  insert into public.profiles (
    id, email, display_name, role, employee_id, company_id, site_id, business_area_id
  ) values (
    new.id, login_email,
    coalesce(
      nullif(new.raw_user_meta_data ->> 'display_name', ''),
      nullif(btrim(concat_ws(' ', person.first_name, person.last_name)), ''),
      split_part(login_email, '@', 1)
    ),
    'worker', person.id,
    coalesce(person.company_id, 'company-suncor'),
    coalesce(person.site_id, 'site-mildred-lake'),
    coalesce(person.business_area_id, 'business-area-sgd')
  )
  on conflict (id) do update set
    email = excluded.email,
    display_name = excluded.display_name,
    employee_id = coalesce(public.profiles.employee_id, excluded.employee_id),
    company_id = coalesce(public.profiles.company_id, excluded.company_id),
    site_id = coalesce(public.profiles.site_id, excluded.site_id),
    business_area_id = coalesce(public.profiles.business_area_id, excluded.business_area_id);

  return new;
end;
$$;

-- Keep the employee shift as a stale-review check, never as a second copy.
create or replace function public.repair_account_health_v1(
  p_actor uuid, p_action text, p_profile uuid, p_employee text,
  p_home text, p_email text, p_first text, p_last text,
  p_area text, p_site text, p_company text, p_versions jsonb
) returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  person public.employees%rowtype;
  account public.profiles%rowtype;
  related public.profiles%rowtype;
  seen integer := 0;
begin
  if p_actor = p_profile or not exists (
    select 1 from public.profiles where id = p_actor and role = 'admin' and company_id = p_company
    for share
  ) then return false; end if;

  -- Serialize decisions on this roster row, including two admins trying to
  -- detach different logins at once. Never substitute a different employee.
  select * into person from public.employees
    where id = p_employee and is_active and company_id = p_company
      and site_id = p_site and business_area_id = p_area
    for update;
  if not found or person.schedule_id is distinct from p_home
    or person.email is distinct from p_email or person.first_name is distinct from p_first
    or person.last_name is distinct from p_last then return false; end if;

  for related in select * from public.profiles
    where id = p_profile or employee_id = p_employee order by id for update
  loop
    if related.company_id <> p_company or related.site_id <> p_site or related.business_area_id <> p_area
      or related.updated_at is distinct from (p_versions ->> related.id::text)::timestamptz
      or (p_action = 'unlink' and related.role <> 'worker') then return false; end if;
    seen := seen + 1;
    if related.id = p_profile then account := related; end if;
  end loop;
  if account.id is null or seen <> (select count(*) from jsonb_object_keys(p_versions)) then return false; end if;

  if p_action = 'unlink' then
    if seen < 2 or account.employee_id is distinct from p_employee then return false; end if;
    update public.profiles set employee_id = null where id = p_profile;
    delete from public.mobile_sessions where user_id = p_profile;
    return true;
  end if;

  if seen <> 1 or nullif(btrim(person.email), '') is null
    or lower(btrim(account.email)) <> lower(btrim(person.email)) then return false; end if;
  if p_action = 'link' then
    if account.employee_id is not null or account.role not in ('leader', 'worker')
      or lower(regexp_replace(btrim(account.display_name), '\s+', ' ', 'g')) <>
         lower(regexp_replace(btrim(concat_ws(' ', person.first_name, person.last_name)), '\s+', ' ', 'g'))
      then return false; end if;
    update public.profiles set employee_id = person.id where id = account.id;
  else
    return false;
  end if;
  return true;
end;
$$;

revoke all on function public.repair_account_health_v1(uuid,text,uuid,text,text,text,text,text,text,text,text,jsonb)
  from public, anon, authenticated;
grant execute on function public.repair_account_health_v1(uuid,text,uuid,text,text,text,text,text,text,text,text,jsonb)
  to service_role;

-- RESTRICT intentionally stops the migration if an unexpected view depends on the column.
alter table public.profiles drop column if exists schedule_id restrict;
notify pgrst, 'reload schema';

commit;
