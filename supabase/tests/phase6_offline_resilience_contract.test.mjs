import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const migrationPath = new URL('../migrations/20261223090000_phase6_offline_resilience.sql', import.meta.url);

async function readMigration() {
  return readFile(migrationPath, 'utf8');
}

test('phase 6 offline migration is additive, tenant-scoped and RLS-protected', async () => {
  const sql = await readMigration();
  assert.match(sql, /create table if not exists public\.offline_operation_receipts/);
  assert.match(sql, /constraint offline_operation_receipts_property_operation_key unique \(property_id, operation_id\)/);
  assert.match(sql, /alter table public\.offline_operation_receipts enable row level security/);
  assert.match(sql, /alter table public\.offline_operation_receipts force row level security/);
  assert.match(sql, /revoke all on table public\.offline_operation_receipts from public, anon, authenticated/);
  assert.match(sql, /grant select on table public\.offline_operation_receipts to authenticated/);
  assert.match(sql, /is_platform_owner\(\)\s+or public\.is_member_of_property\(property_id\)/);
  assert.doesNotMatch(sql, /\bdrop\s+(table|column|function)\b/i);
  assert.doesNotMatch(sql, /\balter\s+table\s+public\.(?!offline_operation_receipts)/i);
});

test('offline context RPC verifies auth, property membership, entitlement and returns canonical scope fields', async () => {
  const sql = await readMigration();
  assert.match(sql, /create or replace function public\.fn_offline_context\(p_property_id uuid\)/);
  assert.match(sql, /v_uid uuid := auth\.uid\(\)/);
  assert.match(sql, /'AUTH_REQUIRED'/);
  assert.match(sql, /public\.is_platform_owner\(\) or public\.is_member_of_property\(p_property_id\)/);
  assert.match(sql, /public\.fn_property_entitlement\(p_property_id\)/);
  assert.match(sql, /'Property access is suspended or not active\.'/);
  assert.match(sql, /'user_id', v_uid/);
  assert.match(sql, /'property_id', p_property_id/);
  assert.match(sql, /grant execute on function public\.fn_offline_context\(uuid\) to authenticated, service_role/);
});

test('offline apply RPC is idempotent by operation UUID and never confirms payment or online-only writes', async () => {
  const sql = await readMigration();
  assert.match(sql, /create or replace function public\.fn_apply_offline_operation/);
  assert.match(sql, /pg_advisory_xact_lock/);
  assert.match(sql, /where property_id = p_property_id and operation_id = p_operation_id/);
  assert.match(sql, /v_existing\.user_id <> v_uid/);
  assert.match(sql, /'operation_id_reused'/);
  assert.match(sql, /'duplicate', true/);
  assert.match(sql, /'payment_status', 'unverified'/);
  assert.match(sql, /v_code := 'PAYMENT_NOT_CONFIRMED'/);
  assert.doesNotMatch(sql, /v_payment_status\s*:=\s*'confirmed'/i);
  assert.doesNotMatch(sql, /'payment_status',\s*'confirmed'/i);
  assert.match(sql, /'requires_online_authoritative'/);
  assert.match(sql, /p_operation_type in \(\s*'inventory\.adjustment',\s*'folio\.posting',\s*'reservation\.change'\s*\)/);
  assert.match(sql, /v_outcome := 'conflict'/);
  assert.match(sql, /'offline_operation_not_permitted'/);
  assert.match(sql, /grant execute on function public\.fn_apply_offline_operation\([^)]*\) to authenticated, service_role/);
});

test('offline mutation surfaces never call Supabase outside the transport services or use localStorage for transactions', async () => {
  const files = [
    new URL('../../src/offline/offlineResilience.test.mjs', import.meta.url),
    new URL('../../src/offline/operationCatalog.js', import.meta.url),
  ];
  for (const file of files) assert.ok(await readFile(file, 'utf8'));
  const offlineDir = new URL('../../src/offline/', import.meta.url);
  const { readdir } = await import('node:fs/promises');
  const names = await readdir(offlineDir);
  for (const name of names) {
    if (!/\.(js|jsx)$/.test(name)) continue;
    const source = await readFile(new URL(name, offlineDir), 'utf8');
    assert.doesNotMatch(source, /localStorage\./, `${name} must not persist operational transactions in localStorage`);
    if (name !== 'supabaseTransport.js' && name !== 'OfflineProvider.jsx' && name !== 'offlineActions.js') {
      assert.doesNotMatch(source, /from ['"]@\/lib\/supabaseClient['"]/, `${name} must not import Supabase directly`);
    }
  }
});

test('service worker caches only the static shell and never Supabase/API/auth/RPC responses', async () => {
  const sw = await readFile(new URL('../../public/sw.js', import.meta.url), 'utf8');
  assert.match(sw, /CACHE_VERSION/);
  assert.match(sw, /request\.method !== 'GET'/);
  assert.match(sw, /URL\(request\.url\)/);
  assert.match(sw, /skipWaiting/);
  assert.match(sw, /clients\.claim/);
  assert.match(sw, /self\.addEventListener\('fetch'/);
  assert.match(sw, /url\.origin !== self\.location\.origin/);
  assert.match(sw, /API_PATH_PREFIXES/);
  assert.match(sw, /authorization/);
  assert.match(sw, /apikey/);
  assert.doesNotMatch(sw, /caches\.match\([^)]*\)[\s\S]{0,80}supabase/i);
});
