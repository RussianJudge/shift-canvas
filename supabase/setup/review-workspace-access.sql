-- Read only. Run in the private SQL editor; results include personal information.
-- Missing history alone is not evidence of an unauthorized account.
with review as (
  select u.id, u.email, u.created_at, p.role, p.employee_id,
    case
      when p.id is null then 'Missing profile'
      when u.email_confirmed_at is null then 'Unconfirmed email'
      when lower(btrim(u.email)) is distinct from lower(btrim(p.email)) then 'Auth/profile email mismatch'
      when p.employee_id is null and p.role = 'admin' then 'Review standalone administrator'
      when p.employee_id is null then 'Blocked: no employee'
      when e.id is null or e.is_active is not true then 'Blocked: missing or inactive employee'
      when (e.company_id, e.site_id, e.business_area_id) is distinct from
           (p.company_id, p.site_id, p.business_area_id) then 'Blocked: different workspace'
      when lower(btrim(e.email)) is distinct from lower(btrim(p.email)) then 'Check roster email'
    end as issue,
    exists (select 1 from public.account_invites i
            where i.used_by_user_id = u.id and i.used_at is not null) as has_invite_history
  from auth.users u
  left join public.profiles p on p.id = u.id
  left join public.employees e on e.id = p.employee_id
)
select * from review where issue is not null or not has_invite_history or role in ('admin','leader')
order by issue nulls last, role, created_at desc;
