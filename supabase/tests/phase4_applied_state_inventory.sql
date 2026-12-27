-- Typed-confirmation, read-only applied-state inventory for Phase 4.
-- Never edit this file to include DDL, DML, business rows, credentials, or secrets.
-- The caller must set default_transaction_read_only=on and verify the target host/database first.

\echo === ENVIRONMENT ===
select current_database() as database_name,
       current_user as database_user,
       version() as server_version;

\echo === MIGRATION LEDGER ===
select to_regclass('supabase_migrations.schema_migrations') as ledger_table;

select version, name
from supabase_migrations.schema_migrations
where version in (
  '0030', '0031', '0032', '0035', '0060',
  '20261114100000', '20261115044500', '20261115120000',
  '20261117133000', '20261117134500', '20261117140000',
  '20261119120000', '20261125111000',
  '20261127120000', '20261129100000'
)
   or name ilike '%night%audit%'
   or name ilike '%laundry%'
   or name ilike '%channel%'
   or name ilike '%report%'
order by version, name;

\echo === FUNCTION CATALOG ===
select n.nspname as schema_name,
       p.proname as function_name,
       pg_catalog.oidvectortypes(p.proargtypes) as arguments,
       pg_get_function_result(p.oid) as returns,
       p.prosecdef as security_definer,
       p.proconfig as settings,
       pg_get_userbyid(p.proowner) as owner,
       pg_get_functiondef(p.oid) as definition
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in (
    'fn_daily_pos_summary', 'fn_management_report', 'fn_management_sales_detail',
    'fn_get_business_date', 'fn_night_audit_precheck', 'fn_run_night_audit',
    'fn_night_audit_history', 'fn_phase4b_management_report',
    'fn_phase4b_reconciliation_report',
    'fn_open_cashier_shift', 'fn_close_cashier_shift', 'fn_cashier_shift_summary',
    'fn_shift_report', 'fn_channel_connection_upsert', 'fn_queue_channel_sync',
    'fn_receive_channel_reservation', 'fn_create_laundry_order',
    'fn_create_laundry_order_with_folio', 'fn_get_subscription',
    'fn_upsert_subscription', 'fn_subscription_access',
    'fn_record_subscription_event', 'fn_employee_permission_codes'
  )
order by p.proname, arguments;

\echo === FUNCTION GRANTS ===
select p.proname as function_name,
       pg_catalog.oidvectortypes(p.proargtypes) as arguments,
       has_function_privilege('anon', p.oid, 'EXECUTE') as anon_execute,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') as authenticated_execute,
       has_function_privilege('service_role', p.oid, 'EXECUTE') as service_role_execute,
       p.proacl
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname = 'public'
  and p.proname in (
    'fn_daily_pos_summary', 'fn_management_report', 'fn_run_night_audit',
    'fn_phase4b_management_report', 'fn_phase4b_reconciliation_report',
    'fn_open_cashier_shift', 'fn_close_cashier_shift', 'fn_shift_report',
    'fn_channel_connection_upsert', 'fn_queue_channel_sync',
    'fn_receive_channel_reservation', 'fn_create_laundry_order',
    'fn_create_laundry_order_with_folio', 'fn_subscription_access',
    'fn_employee_permission_codes'
  )
order by p.proname, arguments;

\echo === RELEVANT TABLES AND RLS ===
select c.oid::regclass as table_name,
       c.relrowsecurity as rls_enabled,
       c.relforcerowsecurity as rls_forced
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public'
  and c.relkind = 'r'
  and c.relname in (
    'night_audits', 'property_business_dates', 'cashier_shifts',
    'cashier_refunds', 'cashier_adjustments', 'pos_receipts',
    'pos_receipt_payments', 'folio_charges', 'payments',
    'booking_engine_settings', 'channel_connections', 'channel_sync_queue',
    'channel_reservation_events', 'property_subscriptions', 'subscription_events',
    'products', 'property_settings'
  )
order by 1::text;

\echo === RELEVANT POLICIES ===
select schemaname, tablename, policyname, roles, cmd, qual, with_check
from pg_policies
where schemaname = 'public'
  and tablename in (
    'night_audits', 'property_business_dates', 'cashier_shifts',
    'cashier_refunds', 'cashier_adjustments', 'pos_receipts',
    'pos_receipt_payments', 'folio_charges', 'payments',
    'booking_engine_settings', 'channel_connections', 'channel_sync_queue',
    'channel_reservation_events', 'property_subscriptions', 'subscription_events',
    'products', 'property_settings'
  )
order by tablename, policyname;

\echo === RELEVANT COLUMNS ===
select table_name, column_name, data_type, is_nullable, column_default
from information_schema.columns
where table_schema = 'public'
  and (
    (table_name = 'night_audits' and column_name in (
      'status', 'total_revenue', 'room_revenue', 'vat', 'notes', 'request_key'
    ))
    or (table_name = 'property_settings' and column_name = 'pos_cash_variance_threshold')
    or (table_name = 'cashier_shifts' and column_name in (
      'variance_approved_by', 'variance_approved_at', 'opening_notes'
    ))
    or (table_name = 'property_subscriptions' and column_name in (
      'property_id', 'status', 'enabled_modules'
    ))
    or (table_name = 'pos_receipt_payments' and column_name in (
      'payment_method', 'amount', 'folio_charge_id'
    ))
  )
order by table_name, column_name;
