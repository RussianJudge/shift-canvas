# Schwifty push notifications

The switch under **Notifications > Settings > Push notifications** is off
by default. It registers only this mobile session (14 days), not every
device on the account. Turn it on again after a new sign-in. Email settings
are independent. Expo Go and the demo still work without push.

New inbox notices for overtime postings, removed overtime, temporary loans
and mutual approvals are eligible. Alerts show the category, not names,
dates, or assignments. A tap opens the authenticated inbox. Old notifications
and updates to existing rows are not broadcast.

## 1. Connect the native project

From `mobile/`, confirm that `app.getschwifty.mobile` is the desired Apple
bundle identifier and Android package **before** registering either app.
Use the same identifiers in [app.json](app.json), Apple and Firebase.

```sh
npm ci
npx eas-cli@latest login
npx eas-cli@latest init
npx expo config --type public
```

Link to the correct Expo project. If EAS cannot edit the dynamic config, add
the project's actual UUID at `expo.extra.eas.projectId` in `app.json` and the
Expo owner if needed. Verify the UUID in the public config. It isn't a secret.

- **iOS:** use the Apple Developer team for this bundle ID. Register the test
  iPhone for internal distribution and let EAS configure signing and an APNs
  push key during the first build. See [Expo push setup](https://docs.expo.dev/push-notifications/push-notifications-setup/).
- **Android:** register the package in Firebase. Set the EAS **file** variable
  `GOOGLE_SERVICES_JSON` to the matching Android client `google-services.json`
  for each build environment. Locally set it to the file path. Upload the
  **separate** FCM v1 service-account key through
  `npx eas-cli@latest credentials -p android`, not into the app or Git.
  See [Expo's FCM instructions](https://docs.expo.dev/push-notifications/fcm-credentials/).

## 2. Activate the server

1. Apply [the push migration](../supabase/migrations/202612210001_mobile_push.sql)
   after the existing mobile sessions and notifications migrations. It adds
   service-only device and job tables and an insert trigger. It does not send
   anything by itself.
2. Generate a new random secret (at least 32 random bytes, encoded as hex).
   Store the same value in **Vercel Production** as `SCHWIFTY_PUSH_SECRET`
   and **Supabase Vault** as `schwifty_push_secret`. Never reuse a database
   key or put the secret in a public variable. If Expo push security is enabled,
   set `EXPO_ACCESS_TOKEN` on the server only.
3. Deploy the Next.js app with both `/api/mobile/push` and
   `/api/internal/mobile-push`. Registration and dispatch are disabled in
   Vercel previews and without the secret. A shared database still queues
   inbox inserts from any backend writing with its service role. Test with
   an isolated database, not production employee records.
4. Enable Supabase Cron (`pg_cron`) and `pg_net`. Verify the destination is
   the canonical HTTPS origin without a redirect. Run
   [the cron setup](../supabase/setup/mobile-push-cron.sql) as postgres in
   the matching project. It targets `https://getschwifty.app`; change that
   URL first for an isolated environment. See [Cron](https://supabase.com/docs/guides/cron/quickstart)
   and [Vault-backed HTTP jobs](https://supabase.com/docs/guides/functions/schedule-functions).

Cron checks every 30 seconds and calls the protected POST endpoint only if
jobs are due. The worker claims up to 100 jobs, skips stale or read notices,
retries temporary failures and [checks Expo receipts](https://docs.expo.dev/push-notifications/sending-notifications/)
after 15 minutes. Sending stops after five attempts or one hour. The inbox
remains authoritative: delivery is best effort, and a lost response can lead
to a duplicate alert. Revoking a session removes its devices and queued jobs;
expired sessions cannot receive new jobs. Already submitted alerts cannot
be recalled. To pause dispatch, disable the `schwifty-mobile-push` cron job.

## 3. Verify on devices

```sh
npx eas-cli@latest build --profile development --platform ios
npx eas-cli@latest build --profile development --platform android
npx expo start --dev-client
```

Install the builds, connect to Metro, and sign in with a linked test employee.
Confirm no prompt on launch. Enable push in settings, accept permission,
and create an eligible notice from a second test account. Verify foreground
unread count, background alert and cold-start tap into Notifications. Deny
permission and test the phone settings link. Disable push, then test sign-out:
new notices should still appear in the inbox but not reach that device.

For local checks without any credentials, run `npm test` at the repository
root. To exercise the migration on a disposable PostgreSQL instance too,
install `@electric-sql/pglite` in a temporary npm prefix outside the repo and
run `node tests/performance/mobile-push-db.mjs /path/to/that/prefix` from the root.
