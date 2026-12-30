-- Deploy with the invitation-only backend. Do not reapply earlier versions of
-- handle_new_auth_user: public Auth inserts must fail even if signup is enabled.
begin;

alter table public.account_invites
  add column verification_hash text,
  add column verification_sent_at timestamptz,
  add column verification_sends integer not null default 0 check (verification_sends between 0 and 5),
  add column signup_user_id uuid unique;

alter table public.account_invites enable row level security;
revoke all on public.account_invites from public, anon, authenticated;
grant select, insert, update on public.account_invites to service_role;
revoke insert, update, delete on public.profiles from public, anon, authenticated;

-- Legacy links were shared with the issuer and have no separate mailbox proof.
update public.account_invites set expires_at = now()
where used_at is null and expires_at > now();

-- A reissue replaces, rather than supplements, an outstanding invitation.
create or replace function public.replace_pending_invites()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if new.created_by_profile_id is null or new.verification_hash is null then
    raise exception 'Invitation issuer and verification are required';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(lower(btrim(new.email)), 0));
  update public.account_invites set expires_at = now(), signup_user_id = null
    where company_id = new.company_id and site_id = new.site_id and business_area_id = new.business_area_id
      and used_at is null and expires_at > now()
      and (lower(btrim(email)) = lower(btrim(new.email))
        or (new.employee_id is not null and employee_id = new.employee_id));
  return new;
end;
$$;
revoke all on function public.replace_pending_invites() from public, anon, authenticated;
create trigger replace_pending_invites before insert on public.account_invites
  for each row execute function public.replace_pending_invites();

create or replace function public.handle_new_auth_user()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  invitation public.account_invites%rowtype;
  person public.employees%rowtype;
  login_email text := lower(btrim(coalesce(new.email, '')));
begin
  -- The server supplies a random Auth UUID only after validating both proofs.
  -- Never authorize from raw_user_meta_data or a match on email alone.
  select * into invitation from public.account_invites
    where signup_user_id = new.id and used_at is null and expires_at > clock_timestamp()
      and verification_hash is not null and lower(btrim(email)) = login_email
    for update;
  if not found or login_email = '' then
    raise exception 'Invitation required';
  end if;

  if invitation.employee_id is not null then
    select * into person from public.employees
      where id = invitation.employee_id and is_active
        and lower(btrim(email)) = login_email
        and company_id = invitation.company_id and site_id = invitation.site_id
        and business_area_id = invitation.business_area_id
      for update;
    if not found or exists (select 1 from public.profiles where employee_id = invitation.employee_id) then
      raise exception 'Invitation no longer matches an available employee';
    end if;
  elsif invitation.role <> 'admin' then
    raise exception 'Employee required';
  end if;

  if not exists (
    select 1 from public.profiles issuer
    join public.sites s on s.id = invitation.site_id and s.company_id = issuer.company_id
    join public.business_areas a on a.id = invitation.business_area_id and a.site_id = s.id
    left join public.employees manager on manager.id = issuer.employee_id
      and manager.is_active and manager.company_id = issuer.company_id
      and manager.site_id = issuer.site_id and manager.business_area_id = issuer.business_area_id
    where issuer.id = invitation.created_by_profile_id and issuer.company_id = invitation.company_id
      and ((issuer.role = 'admin' and (issuer.employee_id is null or manager.id is not null))
        or (issuer.role = 'leader' and invitation.role = 'worker'
          and issuer.site_id = invitation.site_id and issuer.business_area_id = invitation.business_area_id
          and manager.schedule_id = person.schedule_id))
    for share of issuer
  ) then
    raise exception 'Invitation no longer authorized';
  end if;

  insert into public.profiles (id, email, display_name, role, employee_id, company_id, site_id, business_area_id)
    values (new.id, login_email,
      coalesce(nullif(btrim(new.raw_user_meta_data ->> 'display_name'), ''), invitation.display_name),
      invitation.role, invitation.employee_id, invitation.company_id, invitation.site_id, invitation.business_area_id);

  update public.account_invites
    set used_at = clock_timestamp(), used_by_user_id = new.id, signup_user_id = null, verification_hash = null
    where id = invitation.id and used_at is null and expires_at > clock_timestamp();
  if not found then raise exception 'Invitation expired'; end if;
  return new;
end;
$$;
revoke all on function public.handle_new_auth_user() from public, anon, authenticated;
drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_auth_user();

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
  left join public.employees e on e.id = p.employee_id and e.is_active
    and e.company_id = c.id and e.site_id = home.id and e.business_area_id = area.id
  left join public.schedules s on s.id = e.schedule_id
    and s.company_id = c.id and s.site_id = home.id and s.business_area_id = area.id
  where p.email = p_email
    and ((p.role = 'admin' and p.employee_id is null) or e.id is not null)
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

notify pgrst, 'reload schema';
commit;
