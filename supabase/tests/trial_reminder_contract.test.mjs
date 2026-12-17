import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';

const migration = readFileSync(new URL('../migrations/20261217100000_trial_reminder_tracking.sql', import.meta.url), 'utf8');
const edge = readFileSync(new URL('../functions/send-subscription-reminders/index.ts', import.meta.url), 'utf8');
const demo = readFileSync(new URL('../functions/public-demo-request/index.ts', import.meta.url), 'utf8');

test('trial reminders are limited to the configured milestones and deduplicated per property', () => {
  assert.match(migration, /UNIQUE\s*\(property_id,\s*reminder_day\)/i);
  assert.match(migration, /reminder_day integer NOT NULL CHECK \(reminder_day IN \(3,5,6,7\)\)/i);
  assert.match(migration, /REVOKE ALL ON public\.property_trial_reminders FROM PUBLIC, anon, authenticated/i);
  assert.match(edge, /const milestones = \[3, 5, 6, 7\]/);
  assert.match(edge, /now \+ \(7 - day\) \* 86400000/);
  assert.match(edge, /now \+ \(8 - day\) \* 86400000/);
  assert.match(edge, /\.eq\('status', 'failed'\)/);
  assert.match(edge, /\.eq\('id', claimId\)/);
  assert.match(edge, /Idempotency-Key/);
  assert.match(edge, /x-cron-secret/);
});

test('repeat demo requests are deduplicated even after the request is marked contacted', () => {
  assert.match(demo, /\.gte\('requested_at', cutoff\)/);
  assert.match(demo, /\.order\('requested_at', \{ ascending: false \}\)/);
  assert.doesNotMatch(demo, /\.eq\('status', 'pending'\)/);
});

test('reminder delivery does not mutate subscription entitlement or extend trial dates', () => {
  assert.doesNotMatch(edge, /\.update\(\{[^}]*trial_ends_at/s);
});
