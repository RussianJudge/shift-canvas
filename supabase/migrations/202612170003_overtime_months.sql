-- Called only by the server, with the refreshed viewer's identity and context.
-- Return only distinct month keys, regardless of the number of shifts in a month.
create or replace function public.get_overtime_months_v1(
  p_email text, p_active_site_id text, p_active_business_area_id text, p_current_month text
)
returns text[]
language sql stable security invoker
set search_path = ''
as $$
  with visible_areas as (
    select s.company_id, s.id as site_id, b.id as business_area_id
    from public.profiles viewer
    join public.sites s on s.company_id = viewer.company_id
    join public.business_areas b on b.site_id = s.id
    where viewer.email = p_email and (
      (viewer.role in ('worker', 'leader') and s.id = viewer.site_id and b.id = viewer.business_area_id)
      or (viewer.role = 'admin'
        and (p_active_site_id is null or s.id = p_active_site_id)
        and (p_active_business_area_id is null or
          (p_active_site_id is not null and b.id = p_active_business_area_id)))
    )
  )
  select array(
    select c.month_key from public.completed_sets c
    join visible_areas v using (company_id, site_id, business_area_id)
    where c.month_key >= p_current_month
    union
    select to_char(o.assignment_date, 'YYYY-MM') from public.overtime_claims o
    join visible_areas v using (company_id, site_id, business_area_id)
    where o.assignment_date >= (p_current_month || '-01')::date
    union
    select m.month_key from public.manual_overtime_postings m
    join visible_areas v using (company_id, site_id, business_area_id)
    where m.month_key >= p_current_month
    order by 1
  );
$$;

revoke all on function public.get_overtime_months_v1(text, text, text, text) from public, anon, authenticated;
grant execute on function public.get_overtime_months_v1(text, text, text, text) to service_role;
