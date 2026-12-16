# Demo trial provisioning rollout

This change provisions a seven-day trial from a public demo request and adds milestone email reminders.

## Required Supabase configuration

Set these Edge Function secrets in the same Supabase project as the app:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `RESEND_API_KEY`
- `EMAIL_FROM`
- `INVITE_APP_URL` (the deployed app origin)
- `SUBSCRIPTION_REMINDER_CRON_SECRET` (a long random secret; do not expose it to browsers)

Deploy the `public-demo-request`, `subscription-renewal-request`, and `send-subscription-reminders` functions after applying migrations.

## Schedule the reminders

The reminder function is intentionally protected by its own secret because it is invoked by a scheduler, not a signed-in tenant. Configure a Supabase Scheduled Edge Function (or another trusted scheduler) to POST to:

`https://<project-ref>.supabase.co/functions/v1/send-subscription-reminders`

Run hourly. Send headers:

- `Content-Type: application/json`
- `x-cron-secret: <SUBSCRIPTION_REMINDER_CRON_SECRET>`
- `apikey: <SUPABASE_ANON_KEY>`

The function sends reminders for trial days 3, 5, 6, and 7. A unique database constraint per property and milestone plus the Resend idempotency key prevents duplicate sends. Failed attempts are recorded for admin investigation; the same milestone is not automatically re-sent.

## Expiry and paid conversion

Do not add a separate job that suspends properties. The existing `fn_property_entitlement` computes whether a trial has expired from `property_subscriptions.trial_ends_at`; this remains the authority for access checks. The reminder function never modifies subscription dates or status.

The existing authenticated `subscription-renewal-request` endpoint allows property owners/admins to request a subscription, upgrade, or renewal. Platform admins must review the request and apply a paid plan through the existing subscription administration workflow. This is a request-to-purchase workflow, not an online payment processor; no payment is collected by this change.

## Staging verification checklist

1. Apply migrations in order and confirm the new reminder table is service-role only.
2. Submit a demo request with a new test email; confirm invitation, profile creation, property membership, and a seven-day subscription.
3. Accept the invitation and sign in; verify the property is visible only to its members.
4. Call the reminder function with an invalid secret (expect 401), then with the configured secret.
5. In staging only, create test trials whose expiry timestamps fall into the day-3, day-5, day-6, and day-7 windows. Run the function twice and verify one reminder row/email per milestone.
6. Verify an expired trial is denied by the existing entitlement guard, and that a platform-admin paid-plan update restores the intended entitlement without resetting unrelated tenant data.
7. Submit a subscription/upgrade request as an owner, then confirm a non-member and a non-owner are denied.
8. Run `npm run lint`, `npm run typecheck`, `npm run test:architecture`, and `npm run build`.

Do not merge or deploy to production until the profile-creation/invitation path, migration assumptions, scheduled email delivery, and entitlement checks pass in staging.
