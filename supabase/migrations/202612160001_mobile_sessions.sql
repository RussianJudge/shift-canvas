-- The device only receives a random bearer secret. Linking to the Supabase
-- session also revokes access when Auth removes it (e.g. a password reset).
create table public.mobile_sessions (
  token_hash text primary key check (length(token_hash) = 64),
  user_id uuid not null references public.profiles(id) on delete cascade,
  auth_session_id uuid not null unique references auth.sessions(id) on delete cascade,
  expires_at timestamptz not null
);

create index mobile_sessions_user_expiry_idx on public.mobile_sessions(user_id, expires_at);
alter table public.mobile_sessions enable row level security;
revoke all on public.mobile_sessions from public, anon, authenticated;
grant select, insert, delete on public.mobile_sessions to service_role;
