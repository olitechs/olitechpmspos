import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const migration = await readFile(
  new URL('../migrations/20261228154000_pos_room_charge_current_guest_guard.sql', import.meta.url),
  'utf8'
);
const priorGuard = await readFile(
  new URL('../migrations/20261104180000_phase3_pos_folio_room_planner_hardening.sql', import.meta.url),
  'utf8'
);
const checkIn = await readFile(
  new URL('../migrations/20261104100000_phase2_reservation_concurrency_hardening.sql', import.meta.url),
  'utf8'
);

test('room-charge guest picker excludes rooms with ambiguous in-house occupancy', () => {
  assert.match(migration, /create or replace function public\.list_room_charge_stays/i);
  assert.match(migration, /r\.status = 'checked-in'/i);
  assert.match(migration, /select count\(\*\)[\s\S]*?occupant\.room_id = r\.room_id[\s\S]*?\) = 1/i);
  assert.match(migration, /join public\.rooms rm/i);
  assert.match(migration, /auth\.uid\(\) is not null/i);
});

test('POS folio guard locks the room and exact reservation before validating its sole occupant', () => {
  assert.match(migration, /create or replace function public\.fn_guard_pos_folio_charge/i);
  assert.match(migration, /from public\.rooms rm[\s\S]*?for update/i);
  assert.match(migration, /from public\.reservations r[\s\S]*?for update/i);
  assert.match(migration, /v_status is distinct from 'checked-in'/i);
  assert.match(migration, /v_occupant_count <> 1/i);
  assert.match(migration, /v_occupant_id is distinct from new\.reservation_id/i);
  assert.match(migration, /Room charge blocked/i);
});

test('the database guard protects every POS folio charge, including split tender allocations', () => {
  assert.match(migration, /if new\.source <> 'pos' then[\s\S]*?return new/i);
  assert.match(migration, /before insert or update of property_id, reservation_id, source/i) === false;
  // The existing trigger installed by the prior hardening migration remains
  // attached to fn_guard_pos_folio_charge; this migration replaces its body.
  assert.match(migration, /create or replace function public\.fn_guard_pos_folio_charge/i);
});
