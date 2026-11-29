import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

const workflow = read('../../.github/workflows/phase4-runtime-sql.yml');
const fixture = read('./fixtures/phase4_runtime_base.sql');
const assertions = read('./phase4_runtime_assertions.sql');
const packageJson = JSON.parse(read('../../package.json'));

test('Phase 4 runtime SQL uses a disposable database and never writes through protected secrets', () => {
  assert.match(workflow, /name: Phase 4 runtime SQL verification/);
  assert.match(workflow, /Production is never used/);
  assert.match(workflow, /image: postgres:17/);
  assert.match(workflow, /POSTGRES_DB: phase4_runtime_test/);
  assert.match(workflow, /Build disposable Phase 4 fixture/);
  assert.match(workflow, /psql -v ON_ERROR_STOP=1 -f supabase\/tests\/fixtures\/phase4_runtime_base\.sql/);

  assert.match(fixture, /isolated GitHub Actions postgres service/);
  assert.match(fixture, /Never apply it to staging, production/);
  assert.doesNotMatch(fixture, /SUPABASE_DB_URL|secrets\./);
  assert.doesNotMatch(assertions, /SUPABASE_DB_URL|secrets\./);
});

test('protected catalog check is manual, read-only and refuses unapproved targets', () => {
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /VERIFY-STAGING/);
  assert.match(workflow, /protected-staging-catalog:/);
  assert.match(workflow, /PHASE4_STAGING_DB_URL: \$\{\{ secrets\.PHASE4_STAGING_DB_URL \}\}/);
  assert.match(workflow, /EXPECTED_STAGING_HOST: \$\{\{ vars\.PHASE4_STAGING_DB_HOST \}\}/);
  assert.match(workflow, /EXPECTED_STAGING_DB: \$\{\{ vars\.PHASE4_STAGING_DB_NAME \}\}/);
  assert.match(workflow, /Refuse unapproved targets and read the protected catalog/);
  assert.match(workflow, /select current_database\(\)/);
  assert.match(workflow, /Protected staging catalog check passed \(read only\)\./);

  const protectedPsqlLines = workflow
    .split('\n')
    .filter((line) => line.includes('psql "$PHASE4_STAGING_DB_URL"'));
  assert.ok(protectedPsqlLines.length >= 2, 'expected protected catalog psql calls');
  assert.ok(
    protectedPsqlLines.every((line) => /-At|-c 'select/.test(line)),
    'protected secret calls must stay read only',
  );
});

test('workflow applies the authoritative migration files to the disposable database', () => {
  for (const migration of [
    'supabase/migrations/20261127120000_phase4b_reporting_permission_and_reconciliation.sql',
    'supabase/migrations/20261129100000_phase4b_adr_revpar_revenue_alignment.sql',
    'supabase/migrations/20261115044500_restore_channel_sync_rpc_functions.sql',
    'supabase/migrations/20261117133000_gate_workspace_rpc_actions_with_employee_permissions.sql',
  ]) {
    assert.ok(workflow.includes(migration), `workflow does not apply ${migration}`);
  }

  assert.match(workflow, /Extract and apply the migrated night audit function/);
  assert.ok(workflow.includes('fn_run_night_audit'));
  assert.ok(workflow.includes('p_property_id uuid, p_notes text'));
  assert.match(workflow, /test -s "\$RUNNER_TEMP\/phase4_night_audit\.sql"/);
  assert.match(workflow, /Verify night audit, reconciliation, void exclusion and channel authorization/);
  assert.match(workflow, /psql -v ON_ERROR_STOP=1 -f supabase\/tests\/phase4_runtime_assertions\.sql/);
});

test('runtime assertions cover the financial boundary and channel authority', () => {
  for (const token of [
    'fn_run_night_audit',
    'Missing employee permission: back_office.reports.view',
    'Close all cashier shifts before running night audit',
    'Resolve all pending cashier adjustments before night audit',
    'Night audit already completed for this business date',
    'fn_phase4b_reconciliation_report',
    'voids_excluded',
    'room_revenue_variance',
    'pos_split_tender_variance',
    'fn_phase4b_management_report',
    'valuation_restricted',
    '{hotel,adr}',
    '{hotel,revpar}',
    'fn_receive_channel_reservation',
    "has_function_privilege('anon'",
    'Channel connection does not belong to this property',
    'Not authorized',
  ]) {
    assert.ok(assertions.includes(token), `runtime assertions missing ${token}`);
  }
});

test('architecture suite registers Stores contracts and the Phase 4 runtime contract', () => {
  const architecture = packageJson.scripts['test:architecture'];
  for (const testFile of [
    'supabase/tests/phase1_stores_requisitions_contract.test.mjs',
    'supabase/tests/phase2_stores_transfers_contract.test.mjs',
    'supabase/tests/phase3_stores_role_authorization_contract.test.mjs',
    'supabase/tests/phase4b_reporting_contract.test.mjs',
    'supabase/tests/phase4_runtime_verification_contract.test.mjs',
  ]) {
    assert.ok(architecture.includes(testFile), `test:architecture omits ${testFile}`);
  }

  const reports = packageJson.scripts['test:reports'];
  assert.match(reports, /reportDefinitions\.test\.mjs/);
  assert.match(reports, /reportDocumentEngine\.test\.mjs/);
  assert.match(reports, /reportExportCore\.test\.mjs/);
});
