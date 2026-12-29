-- Run once as postgres AFTER the API is deployed. Enable pg_cron and pg_net
-- and add schwifty_push_secret to Vault first (see mobile/PUSH.md).
-- Never put the secret itself in the cron command or use a service role key.
select cron.schedule(
  'schwifty-mobile-push', '30 seconds',
  $job$
    select net.http_post(
      url := 'https://getschwifty.app/api/internal/mobile-push',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'Authorization', 'Bearer ' || secret.decrypted_secret
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 25000
    )
    from vault.decrypted_secrets secret
    where secret.name = 'schwifty_push_secret' and exists (
      select 1 from public.mobile_push_jobs where next_attempt <= now()
    );
  $job$
);

-- Also retire devices for expired sessions when there are no messages to send.
select cron.schedule(
  'schwifty-expired-push-devices', '15 3 * * *',
  $job$
    delete from public.mobile_push_devices d using public.mobile_sessions s
    where d.session_hash = s.token_hash and s.expires_at <= now();
  $job$
);
