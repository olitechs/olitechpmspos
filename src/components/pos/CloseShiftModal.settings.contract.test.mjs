import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('./CloseShiftModal.jsx', import.meta.url), 'utf8');

test('shift report settings are loaded through the settings service, not Supabase directly', () => {
  assert.doesNotMatch(source, /supabaseClient/);
  assert.doesNotMatch(source, /\.from\('property_settings'\)/);
  assert.match(source, /import\{getPropertySettings\}from'@\/services\/settingsService';/);
  assert.match(source, /await getPropertySettings\(propertyId\)/);
});

test('shift close submits only canonical shift data and leaves variance authority to the server', () => {
  assert.doesNotMatch(source, /getPosCashVarianceThreshold/);
  assert.doesNotMatch(source, /managerApproved/);
  assert.doesNotMatch(source, /verifyStaffPin|PinPad|ManagerAuthorizationScreen/);
  assert.match(source, /shiftService\.closeShift\(\{shiftId:shift\.id,countedCash:Number\(counted\|\|0\),notes\}\)/);
  assert.match(source, /A variance above \{formatKes\(varianceThreshold\)\} must be closed by a manager account\./);
});

test('the legacy property threshold is preserved for compatibility but no longer drives shift closing', () => {
  const settings = readFileSync(new URL('../../services/settingsService.js', import.meta.url), 'utf8');
  const migration = readFileSync(new URL('../../../supabase/migrations/20261115120000_pos_cash_variance_threshold.sql', import.meta.url), 'utf8');
  assert.match(settings, /pos_cash_variance_threshold/);
  assert.match(settings, /export async function getPosCashVarianceThreshold/);
  assert.match(migration, /add column if not exists pos_cash_variance_threshold numeric\(12,2\) not null default 500/);
  assert.doesNotMatch(source, /getPosCashVarianceThreshold\(propertyId\)/);
});
