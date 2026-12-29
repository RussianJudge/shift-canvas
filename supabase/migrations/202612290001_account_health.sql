-- On-demand repairs only. Installing this function changes no account data.
create function public.repair_account_health_v1(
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
    update public.profiles set employee_id = null, schedule_id = null where id = p_profile;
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
    update public.profiles set employee_id = person.id, schedule_id = person.schedule_id where id = account.id;
  elsif p_action = 'sync' and account.employee_id = person.id then
    update public.profiles set schedule_id = person.schedule_id where id = account.id;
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
