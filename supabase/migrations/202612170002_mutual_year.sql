-- Called only by the server, with the refreshed viewer's identity and context.
-- One JSON result avoids the PostgREST row cap on a full year of exchanges.
create or replace function public.get_mutual_year_v1(
  p_email text, p_active_site_id text, p_active_business_area_id text, p_year integer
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
      (viewer.role in ('worker', 'leader') and s.id = viewer.site_id and b.id = viewer.business_area_id)
      or (viewer.role = 'admin'
        and (p_active_site_id is null or s.id = p_active_site_id)
        and (p_active_business_area_id is null or
          (p_active_site_id is not null and b.id = p_active_business_area_id)))
    )
  ), matched as (
    select p.id, p.owner_employee_id, p.owner_schedule_id, p.status, p.month_key,
           p.accepted_application_id, p.owner_leader_approved_at, p.owner_leader_approved_by_name,
           p.applicant_leader_approved_at, p.applicant_leader_approved_by_name,
           p.created_at, p.company_id, p.site_id, p.business_area_id
    from public.mutual_shift_postings p
    join visible_areas v using (company_id, site_id, business_area_id)
    where exists (
      select 1 from public.mutual_shift_posting_dates d
      join visible_areas dv using (company_id, site_id, business_area_id)
      where d.posting_id = p.id
        and d.swap_date >= make_date(p_year, 1, 1)
        and d.swap_date < make_date(p_year + 1, 1, 1)
    )
  ), offers as (
    select a.id, a.posting_id, a.applicant_employee_id, a.applicant_schedule_id, a.status,
           a.created_at, a.company_id, a.site_id, a.business_area_id
    from public.mutual_shift_applications a
    join visible_areas v using (company_id, site_id, business_area_id)
    join matched p on p.id = a.posting_id
  ), posting_days as (
    select d.posting_id, d.swap_date, d.shift_kind
    from public.mutual_shift_posting_dates d
    join visible_areas v using (company_id, site_id, business_area_id)
    join matched p on p.id = d.posting_id
  ), offer_days as (
    select d.application_id, d.swap_date, d.shift_kind
    from public.mutual_shift_application_dates d
    join visible_areas v using (company_id, site_id, business_area_id)
    join offers a on a.id = d.application_id
  )
  -- Aggregate independently: joining both date lists would multiply shifts.
  select jsonb_build_object(
    'postingRows', coalesce((select jsonb_agg(p order by p.created_at, p.id) from matched p), '[]'),
    'applications', coalesce((select jsonb_agg(a order by a.created_at, a.id) from offers a), '[]'),
    'postingDates', coalesce((select jsonb_agg(d order by d.posting_id, d.swap_date) from posting_days d), '[]'),
    'applicationDates', coalesce((select jsonb_agg(d order by d.application_id, d.swap_date) from offer_days d), '[]')
  );
$$;

revoke all on function public.get_mutual_year_v1(text, text, text, integer) from public, anon, authenticated;
grant execute on function public.get_mutual_year_v1(text, text, text, integer) to service_role;
