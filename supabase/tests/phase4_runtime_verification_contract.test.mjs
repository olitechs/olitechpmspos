import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

const workflow = read('../../.github/workflows/phase4-runtime-sql.yml');
const fixture = read('./fixtures/phase4_runtime_base.sql');
const assertions = read('./phase4_runtime_assertions.sql');
const inventory = read('./phase4_applied_state_inventory.sql');
const packageJson = JSON.parse(read('../../package.json'));

test('Phase 4 runtime SQL uses a disposable database and never writes through protected secrets', () => {
  assert.match(workflow, /name: Phase 4 runtime SQL verification/);
  assert.match(workflow, /No writes are attempted/);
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
  assert.match(workflow, /Type VERIFY-STAGING or VERIFY-PRODUCTION/);
  assert.match(workflow, /VERIFY-STAGING/);
  assert.match(workflow, /protected-staging-catalog:/);
  assert.match(
    workflow,
    /if: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.confirm == 'VERIFY-STAGING' \}\}/,
  );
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

test('production catalog check requires typed confirmation and a read-only target guard', () => {
  assert.match(workflow, /VERIFY-PRODUCTION/);
  assert.match(workflow, /read-only-production-catalog:/);
  assert.match(
    workflow,
    /if: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.confirm == 'VERIFY-PRODUCTION' \}\}/,
  );
  assert.match(workflow, /SUPABASE_DB_URL: \$\{\{ secrets\.SUPABASE_DB_URL \}\}/);
  assert.match(workflow, /EXPECTED_PRODUCTION_HOST: \$\{\{ vars\.PHASE4_PRODUCTION_DB_HOST \}\}/);
  assert.match(
    workflow,
    /EXPECTED_PRODUCTION_PROJECT_REF: \$\{\{ vars\.PHASE4_PRODUCTION_PROJECT_REF \}\}/,
  );
  assert.match(workflow, /EXPECTED_PRODUCTION_DB: \$\{\{ vars\.PHASE4_PRODUCTION_DB_NAME \}\}/);
  assert.match(workflow, /Confirmation input must be exactly VERIFY-PRODUCTION\./);
  assert.match(workflow, /Protected DB secret does not point to the approved production host or project\./);
  assert.match(workflow, /Protected DB target is not the approved production database\./);
  assert.match(workflow, /PGOPTIONS='-c default_transaction_read_only=on'/);
  assert.match(
    workflow,
    /psql "\$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f supabase\/tests\/phase4_applied_state_inventory\.sql/,
  );
  assert.match(workflow, /Protected production catalog inventory completed \(read only\)\./);

  const productionPsqlLines = workflow
    .split('\n')
    .filter((line) => line.includes('psql "$SUPABASE_DB_URL"'));
  assert.equal(productionPsqlLines.length, 2, 'expected only the guarded catalog probe and inventory run');
  assert.ok(
    productionPsqlLines.every((line) => line.includes("PGOPTIONS='-c default_transaction_read_only=on'")),
    'production psql calls must be forced read only',
  );
  assert.ok(productionPsqlLines.some((line) => /-At/.test(line)), 'expected read-only target probe');
  assert.ok(
    productionPsqlLines.some((line) => /-f supabase\/tests\/phase4_applied_state_inventory\.sql/.test(line)),
    'expected read-only inventory run',
  );
});

test('applied-state inventory is catalog-only and registered for CI', () => {
  assert.match(
    inventory,
    /Never edit this file to include DDL, DML, business rows, credentials, or secrets\./,
  );
  assert.match(inventory, /default_transaction_read_only=on/);
  assert.match(inventory, /supabase_migrations\.schema_migrations/);
  assert.match(inventory, /from pg_proc p/);
  assert.match(inventory, /from pg_policies/);
  assert.match(inventory, /from information_schema\.columns/);
  assert.doesNotMatch(inventory, /\b(insert|update|delete|create|alter|drop|grant|revoke)\b/i);

  const pathSections = workflow.split('paths:').slice(1, 3);
  assert.equal(pathSections.length, 2, 'expected pull_request and push path filters');
  assert.ok(
    pathSections.every((section) => section.includes('supabase/tests/phase4_applied_state_inventory.sql')),
    'inventory file must be registered in both path filters',
  );
  assert.ok(
    (workflow.match(/supabase\/tests\/phase4_applied_state_inventory\.sql/g) || []).length >= 3,
    'inventory file must also be used by the production catalog job',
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
