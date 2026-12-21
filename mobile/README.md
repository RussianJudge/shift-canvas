# Schwifty mobile

This Expo app signs in with the same email and password as the website.
It displays personal schedules, team rosters, overtime, mutuals, and notifications. Pull down
to refresh. The app also refreshes when it returns to the foreground.

## Enable live sign-in

1. Apply [the mobile session migration](../supabase/migrations/202612160001_mobile_sessions.sql)
   to the Supabase project used by the website. Deploy the Next.js app including
   `/api/mobile/session`, `/api/mobile/schedule`, `/api/mobile/overtime`,
   `/api/mobile/mutuals`, and `/api/mobile/notifications` to
   `https://getschwifty.app`. Overtime, Mutuals and Notifications use
   the existing tables and mobile sessions.
2. Sign in with a Schwifty account. The phone stores a revocable 14-day session in
   SecureStore. Passwords and schedule data are not saved to disk by the app.

The app connects to `https://getschwifty.app` by default. To override it, set
`EXPO_PUBLIC_API_URL` in `mobile/.env.local` to a trusted origin without a path
and restart Expo. Never put database credentials or service keys in the app.
For simulator development, run `npm run dev` at the repository root and use
`http://localhost:3000` on the iOS simulator or `http://10.0.2.2:3000` on the
Android emulator in development mode. Physical phones require an HTTPS host.
An explicit empty override disables sign-in. Development builds also
offer a separate demo schedule using sample data without any network requests.

## Run locally

From the repository root, install the mobile dependencies once and start Expo.

```sh
cd mobile
npm ci
npx expo login
npx expo start --go
```

Sign in to Expo Go with the same account on your phone. Connect the phone and
computer to the same Wi-Fi network and scan the terminal QR code with the iPhone
Camera or the Android Expo Go scanner. Keep the terminal open while testing.
See [Expo's device guide](https://docs.expo.dev/get-started/start-developing/).

Tap a day or an upcoming shift to see its details. The arrows move one week
at a time. In Team, tap the team name below the tabs to switch rosters. The
selection stays in memory across week changes. My schedule always shows your own
assignments. Accounts without a linked employee have no personal assignments.

`GET /api/mobile/schedule?week=YYYY-MM-DD` takes a Monday and defaults to the
account's home team. The response includes `teams` (ID and name only), `teamId`,
`homeTeamId` and `hasPersonal`. Pass `&team=<id>` from that list for another
team's seven-day roster and rotation. Only the home response includes the
linked employee's 21 personal days. Unavailable teams return 404.

## Overtime

Open Overtime to browse openings by month. Claim confirms the listed dates
together. If the first day shift follows a night shift, only confirm if you
are on a modified schedule and can work it. My claims shows your shifts for the
selected month from today onward. Release confirms the dates on that card.
All roles act as themselves in the app. If a connection drops while saving,
check My claims before retrying. Use a test account and isolated database for
write tests: changes are live on the connected website.

## Mutuals

Choose a year and tap **+** to post regular shifts from your own rotation.
In **Open**, apply by offering the same number of shifts in return.
**My mutuals** shows your posts, offers, swaps, and any leader approvals
you can act on. Review applications on your posts before accepting. When
approval is required, both teams must approve before schedules change.

`GET /api/mobile/mutuals?year=YYYY` loads the board. Changes use
`POST /api/mobile/mutuals` with the signed-in account's mobile session.
As with overtime, use an isolated database to test changes.

## Notifications

The bell shows the unread count. The All and Unread views each load up to
100 recent notices. Tap a card to mark it read, use its link to open the
related board, or tap the trash icon to clear it without changing the shift.
The gear manages email subscriptions shared with the website, not device
push notifications. The website also manages the delivery email address.

`GET /api/mobile/notifications?view=all` also accepts `unread`, `count`, and
`settings`. The same route accepts POST actions `read`, `readAll`, `dismiss`
and `subscribe`. The server determines the recipient from the mobile session.

## Checks

Run `npm run typecheck` and `npx expo export --platform all` from this
directory. The repository's root `npm test` includes the mobile session, roster,
date, overtime, mutuals and rotation tests. The mobile and web dependency installs are separate.
