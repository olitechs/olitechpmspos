-- Minimal disposable PostgreSQL fixture for the Phase 4 SQL runtime checks.
-- This file is only for an isolated GitHub Actions postgres service.
-- Never apply it to staging, production, or any database containing real data.

DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN BYPASSRLS;
  END IF;
END
$roles$;

CREATE SCHEMA IF NOT EXISTS auth;
CREATE SCHEMA IF NOT EXISTS stock_internal;

CREATE OR REPLACE FUNCTION auth.uid()
RETURNS uuid
LANGUAGE sql
STABLE
AS $function$
  SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid
$function$;

CREATE OR REPLACE FUNCTION auth.jwt()
RETURNS jsonb
LANGUAGE sql
STABLE
AS $function$
  SELECT jsonb_strip_nulls(jsonb_build_object(
    'role', COALESCE(NULLIF(current_setting('request.jwt.claim.role', true), ''), 'anon'),
    'sub', NULLIF(current_setting('request.jwt.claim.sub', true), '')
  ))
$function$;

GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION auth.jwt() TO anon, authenticated, service_role;

CREATE TABLE public.test_permission_grants (
  user_id uuid NOT NULL,
  permission_code text NOT NULL,
  PRIMARY KEY (user_id, permission_code)
);

CREATE OR REPLACE FUNCTION public.is_platform_owner()
RETURNS boolean
LANGUAGE sql
STABLE
AS $function$
  SELECT COALESCE(NULLIF(current_setting('request.jwt.claim.platform_owner', true), '')::boolean, false)
$function$;

CREATE OR REPLACE FUNCTION public.is_member_of_property(p_property_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
AS $function$
  SELECT COALESCE(NULLIF(current_setting('request.jwt.claim.member', true), '')::boolean, false)
$function$;

CREATE OR REPLACE FUNCTION public.property_role(p_property_id uuid)
RETURNS text
LANGUAGE sql
STABLE
AS $function$
  SELECT COALESCE(NULLIF(current_setting('request.jwt.claim.property_role', true), ''), 'staff'::text)
$function$;

CREATE OR REPLACE FUNCTION public.current_staff_role(p_property_id uuid)
RETURNS text
LANGUAGE sql
STABLE
AS $function$
  SELECT COALESCE(NULLIF(current_setting('request.jwt.claim.staff_role', true), ''), 'staff'::text)
$function$;

CREATE OR REPLACE FUNCTION public.fn_employee_has_permission(p_property_id uuid, p_permission text)
RETURNS boolean
LANGUAGE sql
STABLE
AS $function$
  SELECT public.is_platform_owner()
      OR EXISTS (
        SELECT 1
        FROM public.test_permission_grants g
        WHERE g.user_id = auth.uid()
          AND g.permission_code = p_permission
      )
$function$;

CREATE OR REPLACE FUNCTION stock_internal.fn_stores_assert_any(p_property_id uuid, p_codes text[])
RETURNS void
LANGUAGE plpgsql
STABLE
AS $function$
BEGIN
  RETURN;
END
$function$;

CREATE OR REPLACE FUNCTION stock_internal.fn_stores_can_view_costs(p_property_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
AS $function$
  SELECT COALESCE(NULLIF(current_setting('request.jwt.claim.view_costs', true), '')::boolean, true)
$function$;

CREATE OR REPLACE FUNCTION stock_internal.fn_stores_can_view_all_requisitions(p_property_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
AS $function$
  SELECT true
$function$;

CREATE OR REPLACE FUNCTION stock_internal.fn_stores_transfer_permissions(p_property_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
AS $function$
  SELECT jsonb_build_object('can_transfer', true, 'can_receive', true)
$function$;

CREATE TABLE public.rooms (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  number text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'available'
);

CREATE TABLE public.reservations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  room_id uuid,
  status text NOT NULL DEFAULT 'confirmed',
  guest_name text,
  rate numeric NOT NULL DEFAULT 0,
  arrival date NOT NULL,
  departure date NOT NULL
);

CREATE TABLE public.laundry_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  reservation_id uuid NOT NULL,
  room_id uuid,
  guest_name text,
  items jsonb NOT NULL DEFAULT '[]'::jsonb,
  total numeric(14,2) NOT NULL DEFAULT 0,
  notes text,
  status text NOT NULL DEFAULT 'pending',
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.folio_charges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  reservation_id uuid,
  source text NOT NULL,
  description text,
  amount numeric NOT NULL DEFAULT 0,
  reversal_of_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  reservation_id uuid,
  folio_charge_id uuid,
  method text NOT NULL DEFAULT 'cash',
  amount numeric NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'posted',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.pos_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  order_number text,
  subtotal numeric NOT NULL DEFAULT 0,
  discount_amount numeric NOT NULL DEFAULT 0,
  vat numeric NOT NULL DEFAULT 0,
  total numeric NOT NULL DEFAULT 0,
  payment_method text NOT NULL DEFAULT 'cash',
  status text NOT NULL DEFAULT 'posted',
  void_reason text,
  voided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.pos_receipt_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  receipt_id uuid NOT NULL,
  payment_method text NOT NULL,
  amount numeric NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.cashier_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  receipt_id uuid,
  method text NOT NULL DEFAULT 'cash',
  amount numeric NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.cashier_shifts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'open',
  variance numeric NOT NULL DEFAULT 0,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);

CREATE TABLE public.cashier_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'approved',
  adjustment_type text NOT NULL,
  amount numeric NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.property_business_dates (
  property_id uuid PRIMARY KEY,
  business_date date NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.night_audits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  business_date date NOT NULL,
  next_business_date date NOT NULL,
  status text NOT NULL,
  started_by uuid,
  total_revenue numeric NOT NULL DEFAULT 0,
  cash_revenue numeric NOT NULL DEFAULT 0,
  card_revenue numeric NOT NULL DEFAULT 0,
  mpesa_revenue numeric NOT NULL DEFAULT 0,
  room_revenue numeric NOT NULL DEFAULT 0,
  refunds numeric NOT NULL DEFAULT 0,
  voids numeric NOT NULL DEFAULT 0,
  discounts numeric NOT NULL DEFAULT 0,
  transaction_count integer NOT NULL DEFAULT 0,
  cashier_variance numeric NOT NULL DEFAULT 0,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (property_id, business_date)
);

CREATE TABLE public.products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  name text NOT NULL,
  current_stock numeric NOT NULL DEFAULT 0,
  cost_price numeric NOT NULL DEFAULT 0
);

CREATE TABLE public.purchase_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'posted',
  purchase_date date NOT NULL,
  total numeric NOT NULL DEFAULT 0
);

CREATE TABLE public.stock_usage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  usage_date date NOT NULL,
  qty numeric NOT NULL DEFAULT 0
);

CREATE TABLE public.inventory_wastage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  quantity numeric NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.stock_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.inventory_locations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  name text NOT NULL
);

CREATE TABLE public.cost_centres (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  name text NOT NULL
);

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY,
  full_name text
);

CREATE TABLE public.requisitions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  req_no text NOT NULL,
  status text NOT NULL DEFAULT 'issued',
  priority text NOT NULL DEFAULT 'normal',
  needed_by date,
  cost_centre_id uuid,
  from_location_id uuid,
  requested_by uuid,
  submitted_at timestamptz,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.requisition_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requisition_id uuid NOT NULL,
  requested_qty numeric NOT NULL DEFAULT 0,
  approved_qty numeric NOT NULL DEFAULT 0,
  issued_qty numeric NOT NULL DEFAULT 0
);

CREATE TABLE public.issue_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  issue_no text NOT NULL,
  status text NOT NULL DEFAULT 'issued',
  requisition_id uuid,
  cost_centre_id uuid,
  from_location_id uuid,
  to_location_id uuid,
  issued_by uuid,
  issued_at timestamptz,
  received_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.issue_note_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_note_id uuid NOT NULL,
  discrepancy_qty numeric NOT NULL DEFAULT 0
);

CREATE TABLE public.stock_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  document_no text NOT NULL,
  status text NOT NULL DEFAULT 'draft',
  reference text,
  notes text,
  from_location_id uuid,
  to_location_id uuid,
  lines jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  expected_at timestamptz,
  dispatched_at timestamptz,
  dispatched_by uuid,
  received_at timestamptz,
  received_by uuid,
  cancelled_at timestamptz,
  discrepancies jsonb NOT NULL DEFAULT '[]'::jsonb,
  is_overdue boolean NOT NULL DEFAULT false
);

CREATE TABLE public.channel_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  provider text NOT NULL DEFAULT 'channel'
);

CREATE TABLE public.channel_sync_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  connection_id uuid,
  event_type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'queued'
);

CREATE TABLE public.channel_reservation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  property_id uuid NOT NULL,
  connection_id uuid,
  external_reservation_id text NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'received',
  error_message text,
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (connection_id, external_reservation_id, event_type)
);

GRANT USAGE ON SCHEMA public, stock_internal TO anon, authenticated, service_role;
