# Invitation-only access

The Personnel link a manager can copy only requests a verification email.
The emailed link also contains a separate random proof. Treat the full email
link as a secret: do not forward it or enable tracking on invitation URLs.
Opening it does not create a user. Submitting the account form validates both
proofs and reserves a random Auth ID. Only the server can reserve an ID.
The Auth insert trigger checks the reservation, inviter, role, recipient and
scope again, then creates the profile and consumes the invite atomically.
Resending invalidates the old email. Password recovery does not create users.

## Coordinated rollout

1. Run `supabase/setup/review-workspace-access.sql` privately. Confirm elevated
   roles and review unlinked workers and leaders in Personnel. A missing
   historical invite or an auto-confirmed email does not prove who owns an
   account. Verify questionable accounts independently before linking them.
   Active employees need no assigned shift; only admins may be standalone.
2. Verify Resend delivery and a trusted HTTPS `NEXT_PUBLIC_SITE_URL`. Test
   against an isolated Supabase project first. A Vercel preview using the
   production database is not an isolated test environment.
3. In Supabase Auth disable **Allow new users to sign up**, leave anonymous
   sign-ins off, and enable **Confirm Email**. Existing sign-in remains
   available. Pause invitations during cutover: older app versions use public
   signup. Keep that setting disabled even if rolling back the app.
4. Deploy the new web and mobile API code before dropping the old profile
   shift column. Apply pending reviewed migrations in order, including
   `202612290001_account_health.sql`, `202612290002_employee_home_shift.sql`,
   and `202612290003_invitation_only.sql`. The invitation migration replaces
   the earlier signup trigger, expires legacy links and updates the session
   RPC. Never restore the old trigger on its own. Reissue outstanding links.
5. Verify that direct signup is unavailable, use a controlled employee inbox
   to redeem one invitation, and confirm the link cannot be reused. Check
   web/mobile sign-in, password reset, and a standalone admin. Confirm no
   older deployments with legacy session checks remain publicly accessible.

## Removing employees

After the invitation rollout, apply `202612290004_employee_offboarding.sql`
as the database owner. Test on an isolated project first. It checks the owner's
Auth permissions, adds a live-session requirement to the workspace policies
and installs a service-only removal function. Do not grant clients access to
Auth tables. The web cookie format changes once: existing users sign in again.
Remove older deployments that still accept email-only cookies or clear work
before deleting an employee. Until this migration runs, removal fails closed.

In **Personnel**, open employee settings and confirm **Remove employee**.
This ends linked sessions, disables the linked logins and expires unused
invitations to or from the employee. Work dated today or later (Edmonton
calendar dates, including today's shift) is released. Past records and used
invites remain. An employee cannot remove themselves. Leaders cannot remove
privileged logins. Unlinked accounts are never disabled by email matching.

Verify a test employee disappears from the roster, a previous web cookie and
mobile token no longer open the workspace, an outstanding invitation fails,
and past assignments still exist. Administrators can then use **Personnel >
Account health > Disabled login** to permanently delete an individual login
by confirming its email. This is irreversible and separate from removal.
For a rehire, create a new employee and issue a new invitation after deleting
the old disabled login. Do not reactivate archived rows.

The server uses [Supabase Admin createUser](https://supabase.com/docs/reference/javascript/auth-admin-createuser)
with email confirmation only after mailbox proof. The trigger also blocks
unreserved dashboard, social and direct API creations. Do not use dashboard
user creation to onboard employees. See [Auth settings](https://supabase.com/docs/guides/auth/general-configuration).

## Local checks

Run `npm test`, `npm run build`, and
`node tests/performance/invitation-only-db.mjs /path/to/pglite-prefix` and
`node tests/performance/offboarding-db.mjs /path/to/pglite-prefix`
with an isolated installation of `@electric-sql/pglite`.
