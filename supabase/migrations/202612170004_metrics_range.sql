-- Compact repeated assignments into date offsets. Leave transfer inference,
-- projected work, covered posts and all window rules in the shared TS reducer.
create or replace function public.get_metrics_range_v1(
  p_email text, p_active_site_id text, p_active_business_area_id text, p_start date, p_end date
)
returns jsonb
language sql stable security invoker
set search_path = ''
as $$
  with visible_areas as (
    select s.company_id, s.id as site_id, b.id as business_area_id
    from public.profiles viewer
    join public.sites s on s.company_id = viewer.company_id
    join public.business_areas b on b.site_id = s.id
    where viewer.email = p_email and (
      (viewer.role = 'leader' and s.id = viewer.site_id and b.id = viewer.business_area_id)
      or (viewer.role = 'admin'
        and (p_active_site_id is null or s.id = p_active_site_id)
        and (p_active_business_area_id is null or
          (p_active_site_id is not null and b.id = p_active_business_area_id)))
    )
  ), main as (
    select a.employee_id, coalesce(a.schedule_id, '') as team, a.competency_id, a.time_code_id,
      case when a.notes like 'OT|%' then a.notes when a.notes like 'MUT|%' then 'MUT|' end as marker,
      array_agg(a.assignment_date - p_start) as days
    from public.schedule_assignments a
    join visible_areas v using (company_id, site_id, business_area_id)
    where a.assignment_date between p_start and p_end
    group by 1,2,3,4,5
  ), sub as (
    select a.employee_id, a.sub_schedule_id, s.summary_time_code_id,
      case when a.notes like 'OT|%' then a.notes when a.notes like 'MUT|%' then 'MUT|' end as marker,
      array_agg(a.assignment_date - p_start) as days
    from public.sub_schedule_assignments a
    join visible_areas v using (company_id, site_id, business_area_id)
    left join public.sub_schedules s on s.id = a.sub_schedule_id
      and (s.company_id, s.site_id, s.business_area_id) = (a.company_id, a.site_id, a.business_area_id)
    where a.assignment_date between p_start and p_end
    group by 1,2,3,4
  )
  select jsonb_build_object(
    'main', coalesce((select jsonb_agg(jsonb_build_array(
      employee_id, team, competency_id, time_code_id, marker, days)) from main), '[]'),
    'sub', coalesce((select jsonb_agg(jsonb_build_array(
      employee_id, sub_schedule_id, summary_time_code_id, marker, days)) from sub), '[]'),
    'claims', coalesce((select jsonb_agg(jsonb_build_array(
      c.employee_id, c.schedule_id, c.competency_id, c.assignment_date) order by c.assignment_date, c.id)
      from public.overtime_claims c
      join visible_areas v using (company_id, site_id, business_area_id)
      where c.assignment_date between p_start and p_end), '[]')
  );
$$;

revoke all on function public.get_metrics_range_v1(text, text, text, date, date) from public, anon, authenticated;
grant execute on function public.get_metrics_range_v1(text, text, text, date, date) to service_role;
