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
  -- Do not coalesce: an unassigned employee must not inherit a stale profile shift.
  cross join lateral (
    select case when p.employee_id is null then p.schedule_id else e.schedule_id end as id
  ) resolved
  left join public.schedules s on s.id = resolved.id
    and s.company_id = c.id and s.site_id = home.id and s.business_area_id = area.id
  where p.email = p_email
    and (p.employee_id is null or e.id is not null)
    and (resolved.id is null or s.id is not null)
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
