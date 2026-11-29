-- Runtime assertions for the Phase 4 financial and channel boundary.
-- Runs only against the disposable database created by .github/workflows/phase4-runtime-sql.yml.
-- Never run this file against staging or production.

\set ON_ERROR_STOP on

SET TIME ZONE 'Africa/Nairobi';

SELECT set_config('request.jwt.claim.role', 'authenticated', false);
SELECT set_config('request.jwt.claim.sub', '30000000-0000-0000-0000-000000000001', false);
SELECT set_config('request.jwt.claim.member', 'true', false);
SELECT set_config('request.jwt.claim.platform_owner', 'false', false);
SELECT set_config('request.jwt.claim.property_role', 'manager', false);
SELECT set_config('request.jwt.claim.staff_role', 'hotel_admin', false);
SELECT set_config('request.jwt.claim.view_costs', 'false', false);

-- ---------------------------------------------------------------------------
-- 1. Migration applyability: all authoritative signatures exist after psql -f.
-- ---------------------------------------------------------------------------
DO $apply$
BEGIN
  IF to_regprocedure('public.fn_run_night_audit(uuid,text)') IS NULL THEN
    RAISE EXCEPTION 'fn_run_night_audit(uuid,text) was not applied';
  END IF;
  IF to_regprocedure('public.fn_create_laundry_order_with_folio(uuid,uuid,jsonb,text)') IS NULL THEN
    RAISE EXCEPTION 'fn_create_laundry_order_with_folio(uuid,uuid,jsonb,text) was not applied';
  END IF;
  IF to_regprocedure('public.fn_phase4b_management_report(uuid,date,date)') IS NULL THEN
    RAISE EXCEPTION 'fn_phase4b_management_report(uuid,date,date) was not applied';
  END IF;
  IF to_regprocedure('public.fn_phase4b_reconciliation_report(uuid,date,date)') IS NULL THEN
    RAISE EXCEPTION 'fn_phase4b_reconciliation_report(uuid,date,date) was not applied';
  END IF;
  IF to_regprocedure('public.fn_receive_channel_reservation(uuid,uuid,text,text,jsonb)') IS NULL THEN
    RAISE EXCEPTION 'fn_receive_channel_reservation(uuid,uuid,text,text,jsonb) was not applied';
  END IF;
END
$apply$;

-- ---------------------------------------------------------------------------
-- 2. Production-shaped fixture data for one Nairobi business date.
-- ---------------------------------------------------------------------------
DELETE FROM public.night_audits;
DELETE FROM public.property_business_dates;
DELETE FROM public.pos_receipt_payments;
DELETE FROM public.cashier_refunds;
DELETE FROM public.cashier_adjustments;
DELETE FROM public.cashier_shifts;
DELETE FROM public.pos_receipts;
DELETE FROM public.payments;
DELETE FROM public.folio_charges;
DELETE FROM public.laundry_orders;
DELETE FROM public.reservations;
DELETE FROM public.rooms;
DELETE FROM public.products;
DELETE FROM public.purchase_orders;
DELETE FROM public.stock_usage;
DELETE FROM public.inventory_wastage;
DELETE FROM public.stock_movements;
DELETE FROM public.stock_transfers;
DELETE FROM public.requisition_lines;
DELETE FROM public.issue_note_lines;
DELETE FROM public.requisitions;
DELETE FROM public.issue_notes;
DELETE FROM public.cost_centres;
DELETE FROM public.inventory_locations;
DELETE FROM public.profiles;
DELETE FROM public.channel_reservation_events;
DELETE FROM public.channel_sync_queue;
DELETE FROM public.channel_connections;
DELETE FROM public.test_permission_grants;

INSERT INTO public.rooms(id, property_id, number, active, status) VALUES
  ('40000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', '101', true, 'available'),
  ('40000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000001', '102', true, 'available');

INSERT INTO public.reservations(id, property_id, room_id, status, rate, arrival, departure) VALUES
  ('50000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001',
   '40000000-0000-0000-0000-000000000001', 'confirmed', 250,
   DATE '2026-11-19', DATE '2026-11-21');

INSERT INTO public.folio_charges(id, property_id, reservation_id, source, description, amount, reversal_of_id, created_at) VALUES
  ('60000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001',
   '50000000-0000-0000-0000-000000000001', 'room', 'Room charge', 400, NULL, '2026-11-20 09:00:00+03'),
  ('60000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000001',
   '50000000-0000-0000-0000-000000000001', 'extra', 'Non-room charge', 20, NULL, '2026-11-20 09:05:00+03'),
  ('60000000-0000-0000-0000-000000000003', '10000000-0000-0000-0000-000000000001',
   '50000000-0000-0000-0000-000000000001', 'room', 'Reversed charge', 100, NULL, '2026-11-20 09:10:00+03'),
  ('60000000-0000-0000-0000-000000000004', '10000000-0000-0000-0000-000000000001',
   '50000000-0000-0000-0000-000000000001', 'room', 'Reversal', -100,
   '60000000-0000-0000-0000-000000000003', '2026-11-20 09:15:00+03');

INSERT INTO public.payments(id, property_id, reservation_id, folio_charge_id, method, amount, status, created_at) VALUES
  ('70000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001',
   '50000000-0000-0000-0000-000000000001', '60000000-0000-0000-0000-000000000001',
   'card', 400, 'posted', '2026-11-20 10:00:00+03'),
  ('70000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000001',
   '50000000-0000-0000-0000-000000000001', '60000000-0000-0000-0000-000000000002',
   'cash', 20, 'posted', '2026-11-20 10:05:00+03');

INSERT INTO public.pos_receipts(id, property_id, order_number, subtotal, discount_amount, vat, total,
                                payment_method, status, void_reason, voided_at, created_at) VALUES
  ('80000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'R-1',
   90, 0, 10, 100, 'cash', 'posted', NULL, NULL, '2026-11-20 11:00:00+03'),
  ('80000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000001', 'R-2',
   180, 0, 20, 200, 'card', 'posted', NULL, NULL, '2026-11-20 11:05:00+03'),
  ('80000000-0000-0000-0000-000000000003', '10000000-0000-0000-0000-000000000001', 'R-3',
   45, 0, 5, 50, 'mpesa', 'posted', NULL, NULL, '2026-11-20 11:10:00+03'),
  ('80000000-0000-0000-0000-000000000004', '10000000-0000-0000-0000-000000000001', 'R-4',
   36, 0, 4, 40, 'room', 'posted', NULL, NULL, '2026-11-20 11:15:00+03'),
  ('80000000-0000-0000-0000-000000000005', '10000000-0000-0000-0000-000000000001', 'R-5',
   54, 0, 6, 60, 'split', 'posted', NULL, NULL, '2026-11-20 11:20:00+03'),
  ('80000000-0000-0000-0000-000000000006', '10000000-0000-0000-0000-000000000001', 'R-6',
   900, 0, 99, 999, 'cash', 'voided', 'runtime void', '2026-11-20 11:25:00+03', '2026-11-20 11:20:00+03');

INSERT INTO public.pos_receipt_payments(id, property_id, receipt_id, payment_method, amount, created_at) VALUES
  ('90000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001',
   '80000000-0000-0000-0000-000000000005', 'cash', 60, '2026-11-20 11:21:00+03');

INSERT INTO public.cashier_refunds(id, property_id, receipt_id, method, amount, created_at) VALUES
  ('a0000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001',
   '80000000-0000-0000-0000-000000000001', 'cash', 7, '2026-11-20 12:00:00+03');

INSERT INTO public.property_business_dates(property_id, business_date) VALUES
  ('10000000-0000-0000-0000-000000000001', DATE '2026-11-20');

INSERT INTO public.products(id, property_id, name, current_stock, cost_price) VALUES
  ('b0000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'Runtime product', 10, 25);

INSERT INTO public.purchase_orders(id, property_id, status, purchase_date, total) VALUES
  ('b0000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000001', 'posted', DATE '2026-11-20', 30);

INSERT INTO public.stock_usage(id, property_id, usage_date, qty) VALUES
  ('b0000000-0000-0000-0000-000000000003', '10000000-0000-0000-0000-000000000001', DATE '2026-11-20', 2);

INSERT INTO public.inventory_wastage(id, property_id, quantity, created_at) VALUES
  ('b0000000-0000-0000-0000-000000000004', '10000000-0000-0000-0000-000000000001', 1, '2026-11-20 12:30:00+03');

INSERT INTO public.stock_movements(id, property_id, created_at) VALUES
  ('b0000000-0000-0000-0000-000000000005', '10000000-0000-0000-0000-000000000001', '2026-11-20 12:35:00+03');

INSERT INTO public.channel_connections(id, property_id, provider) VALUES
  ('c0000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001', 'runtime-channel'),
  ('c0000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000002', 'other-property-channel');

-- ---------------------------------------------------------------------------
-- 3. Night Audit authority: permissions, blockers, posted revenue, void exclusion.
-- ---------------------------------------------------------------------------
DO $night_audit$
DECLARE
  v_audit public.night_audits;
  v_business_date date;
BEGIN
  BEGIN
    PERFORM public.fn_run_night_audit('10000000-0000-0000-0000-000000000001', 'should fail');
    RAISE EXCEPTION 'night audit ran without back_office.reports.view';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'Missing employee permission: back_office.reports.view%' THEN
      RAISE;
    END IF;
  END;

  INSERT INTO public.test_permission_grants(user_id, permission_code) VALUES
    ('30000000-0000-0000-0000-000000000001', 'back_office.reports.view');

  INSERT INTO public.cashier_shifts(id, property_id, status, variance, opened_at, closed_at) VALUES
    ('d0000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001',
     'open', 0, '2026-11-20 07:00:00+03', NULL);

  BEGIN
    PERFORM public.fn_run_night_audit('10000000-0000-0000-0000-000000000001', 'should fail');
    RAISE EXCEPTION 'night audit ran with an open cashier shift';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'Close all cashier shifts before running night audit.%' THEN
      RAISE;
    END IF;
  END;

  UPDATE public.cashier_shifts
  SET status = 'closed', closed_at = '2026-11-20 13:00:00+03'
  WHERE id = 'd0000000-0000-0000-0000-000000000001';

  INSERT INTO public.cashier_adjustments(id, property_id, status, adjustment_type, amount, created_at) VALUES
    ('e0000000-0000-0000-0000-000000000004', '10000000-0000-0000-0000-000000000001',
     'pending', 'refund', 1, '2026-11-20 12:40:00+03');

  BEGIN
    PERFORM public.fn_run_night_audit('10000000-0000-0000-0000-000000000001', 'should fail');
    RAISE EXCEPTION 'night audit ran with a pending adjustment';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'Resolve all pending cashier adjustments before night audit.%' THEN
      RAISE;
    END IF;
  END;

  UPDATE public.cashier_adjustments SET status = 'approved'
  WHERE id = 'e0000000-0000-0000-0000-000000000004';

  INSERT INTO public.cashier_adjustments(id, property_id, status, adjustment_type, amount, created_at) VALUES
    ('e0000000-0000-0000-0000-000000000001', '10000000-0000-0000-0000-000000000001',
     'approved', 'refund', 10, '2026-11-20 12:45:00+03'),
    ('e0000000-0000-0000-0000-000000000002', '10000000-0000-0000-0000-000000000001',
     'approved', 'void', 20, '2026-11-20 12:46:00+03'),
    ('e0000000-0000-0000-0000-000000000003', '10000000-0000-0000-0000-000000000001',
     'approved', 'discount', 5, '2026-11-20 12:47:00+03');

  -- Prove zero tolerance before the successful close. Temporarily break the
  -- authoritative room payment and split tender evidence, then restore it.
  UPDATE public.payments SET amount = 380
  WHERE id = '70000000-0000-0000-0000-000000000001';
  UPDATE public.pos_receipt_payments SET amount = 55
  WHERE id = '90000000-0000-0000-0000-000000000001';

  BEGIN
    PERFORM public.fn_run_night_audit('10000000-0000-0000-0000-000000000001', 'variance must fail');
    RAISE EXCEPTION 'night audit ignored reconciliation variance';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'Night audit reconciliation variance must be zero: room 20.00, pos tax/discount 0.00, split tender -5.00%' THEN
      RAISE;
    END IF;
  END;

  UPDATE public.payments SET amount = 400
  WHERE id = '70000000-0000-0000-0000-000000000001';
  UPDATE public.pos_receipt_payments SET amount = 60
  WHERE id = '90000000-0000-0000-0000-000000000001';

  v_audit := public.fn_run_night_audit('10000000-0000-0000-0000-000000000001', 'runtime check');

  IF v_audit.status <> 'closed' THEN
    RAISE EXCEPTION 'night audit status was %, expected closed', v_audit.status;
  END IF;
  IF v_audit.business_date <> DATE '2026-11-20' OR v_audit.next_business_date <> DATE '2026-11-21' THEN
    RAISE EXCEPTION 'night audit business dates were % / %', v_audit.business_date, v_audit.next_business_date;
  END IF;
  IF v_audit.started_by <> '30000000-0000-0000-0000-000000000001'::uuid THEN
    RAISE EXCEPTION 'night audit actor was not the authenticated manager';
  END IF;
  IF v_audit.total_revenue <> 843 OR v_audit.transaction_count <> 5 THEN
    RAISE EXCEPTION 'night audit counted %, % transactions; expected 843, 5',
      v_audit.total_revenue, v_audit.transaction_count;
  END IF;
  IF v_audit.cash_revenue <> 160 OR v_audit.card_revenue <> 200
     OR v_audit.mpesa_revenue <> 50 OR v_audit.room_revenue <> 440 THEN
    RAISE EXCEPTION 'night audit tender split was cash %, card %, mpesa %, room %',
      v_audit.cash_revenue, v_audit.card_revenue, v_audit.mpesa_revenue, v_audit.room_revenue;
  END IF;
  IF v_audit.refunds <> 7 OR v_audit.voids <> 999 OR v_audit.discounts <> 0 THEN
    RAISE EXCEPTION 'night audit adjustments were refund %, void %, discount %',
      v_audit.refunds, v_audit.voids, v_audit.discounts;
  END IF;
  IF v_audit.cashier_variance <> 0 THEN
    RAISE EXCEPTION 'night audit variance was %, expected 0', v_audit.cashier_variance;
  END IF;

  SELECT business_date INTO v_business_date
  FROM public.property_business_dates
  WHERE property_id = '10000000-0000-0000-0000-000000000001';
  IF v_business_date <> DATE '2026-11-21' THEN
    RAISE EXCEPTION 'business date was not advanced, got %', v_business_date;
  END IF;

  INSERT INTO public.night_audits(
    property_id, business_date, next_business_date, status, started_by
  ) VALUES (
    '10000000-0000-0000-0000-000000000001', DATE '2026-11-21', DATE '2026-11-22', 'closed',
    '30000000-0000-0000-0000-000000000001'
  );

  BEGIN
    PERFORM public.fn_run_night_audit('10000000-0000-0000-0000-000000000001', 'duplicate check');
    RAISE EXCEPTION 'duplicate night audit was accepted';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'Night audit already completed for this business date.%' THEN
      RAISE;
    END IF;
  END;
END
$night_audit$;

-- ---------------------------------------------------------------------------
-- 4. Reconciliation, void exclusion, and authoritative ADR/RevPAR numerator.
-- ---------------------------------------------------------------------------
DO $reconciliation$
DECLARE
  v_reconciliation jsonb;
  v_report jsonb;
BEGIN
  v_reconciliation := public.fn_phase4b_reconciliation_report(
    '10000000-0000-0000-0000-000000000001', DATE '2026-11-20', DATE '2026-11-20'
  );

  IF (v_reconciliation #>> '{row_cap}')::integer <> 500 THEN
    RAISE EXCEPTION 'reconciliation row cap was %, expected 500', v_reconciliation #>> '{row_cap}';
  END IF;
  IF (v_reconciliation #>> '{totals,pos_posted_total}')::numeric <> 450 THEN
    RAISE EXCEPTION 'posted POS total was %, expected 450', v_reconciliation #>> '{totals,pos_posted_total}';
  END IF;
  IF (v_reconciliation #>> '{totals,voids_excluded}')::numeric <> 999 THEN
    RAISE EXCEPTION 'void bucket was %, expected 999', v_reconciliation #>> '{totals,voids_excluded}';
  END IF;
  IF (v_reconciliation #>> '{totals,room_revenue_variance}')::numeric <> 0
     OR (v_reconciliation #>> '{totals,room_payments_excluded_from_variance}')::numeric <> 20 THEN
    RAISE EXCEPTION 'room variance was % with % excluded, expected 0 / 20',
      v_reconciliation #>> '{totals,room_revenue_variance}',
      v_reconciliation #>> '{totals,room_payments_excluded_from_variance}';
  END IF;
  IF (v_reconciliation #>> '{totals,pos_split_tender_total}')::numeric <> 60
     OR (v_reconciliation #>> '{totals,pos_split_tender_allocated}')::numeric <> 60
     OR (v_reconciliation #>> '{totals,pos_split_tender_variance}')::numeric <> 0 THEN
    RAISE EXCEPTION 'split tender evidence was total %, allocated %, variance %',
      v_reconciliation #>> '{totals,pos_split_tender_total}',
      v_reconciliation #>> '{totals,pos_split_tender_allocated}',
      v_reconciliation #>> '{totals,pos_split_tender_variance}';
  END IF;
  IF jsonb_array_length(v_reconciliation -> 'posted_receipts') <> 5
     OR jsonb_array_length(v_reconciliation -> 'voids') <> 1
     OR (v_reconciliation #>> '{truncated,posted_receipts}')::boolean <> false THEN
    RAISE EXCEPTION 'reconciliation buckets do not separate posted receipts from voids';
  END IF;

  v_report := public.fn_phase4b_management_report(
    '10000000-0000-0000-0000-000000000001', DATE '2026-11-20', DATE '2026-11-20'
  );

  IF (v_report #>> '{hotel,room_revenue}')::numeric <> 400
     OR (v_report #>> '{hotel,room_folio_revenue}')::numeric <> 400
     OR (v_report #>> '{hotel,adr}')::numeric <> 400
     OR (v_report #>> '{hotel,revpar}')::numeric <> 200 THEN
    RAISE EXCEPTION 'room metrics were revenue %, folio %, adr %, revpar %; expected 400 / 400 / 400 / 200',
      v_report #>> '{hotel,room_revenue}', v_report #>> '{hotel,room_folio_revenue}',
      v_report #>> '{hotel,adr}', v_report #>> '{hotel,revpar}';
  END IF;
  IF (v_report #>> '{sales,voids_excluded}')::numeric <> 999
     OR (v_report #>> '{sales,pos_posted_total}')::numeric <> 450
     OR (v_report #>> '{sales,pos_net}')::numeric <> 443 THEN
    RAISE EXCEPTION 'sales metrics were voids %, posted %, net %; expected 999 / 450 / 443',
      v_report #>> '{sales,voids_excluded}', v_report #>> '{sales,pos_posted_total}',
      v_report #>> '{sales,pos_net}';
  END IF;
  IF (v_report #>> '{inventory,valuation_restricted}')::boolean <> true
     OR v_report #>> '{inventory,valuation}' IS NOT NULL THEN
    RAISE EXCEPTION 'valuation was exposed without stores.inventory.valuation.view';
  END IF;

  INSERT INTO public.test_permission_grants(user_id, permission_code) VALUES
    ('30000000-0000-0000-0000-000000000001', 'stores.inventory.valuation.view');

  v_report := public.fn_phase4b_management_report(
    '10000000-0000-0000-0000-000000000001', DATE '2026-11-20', DATE '2026-11-20'
  );
  IF (v_report #>> '{inventory,valuation_restricted}')::boolean <> false
     OR (v_report #>> '{inventory,valuation}')::numeric <> 250 THEN
    RAISE EXCEPTION 'valuation was %, restricted %; expected 250 / false',
      v_report #>> '{inventory,valuation}', v_report #>> '{inventory,valuation_restricted}';
  END IF;
END
$reconciliation$;

-- ---------------------------------------------------------------------------
-- 5. Channel authorization: anon cannot execute, service role is explicit,
--    members are property-bound, and event ingestion is idempotent.
-- ---------------------------------------------------------------------------
DO $channel$
DECLARE
  v_signature text := 'public.fn_receive_channel_reservation(uuid,uuid,text,text,jsonb)';
  v_event public.channel_reservation_events;
  v_count integer;
BEGIN
  IF has_function_privilege('anon', v_signature, 'EXECUTE') THEN
    RAISE EXCEPTION 'anon still has EXECUTE on fn_receive_channel_reservation';
  END IF;
  IF NOT has_function_privilege('service_role', v_signature, 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role cannot execute fn_receive_channel_reservation';
  END IF;
  IF NOT has_function_privilege('authenticated', v_signature, 'EXECUTE') THEN
    RAISE EXCEPTION 'authenticated cannot execute fn_receive_channel_reservation';
  END IF;

  PERFORM set_config('request.jwt.claim.role', 'service_role', false);
  PERFORM set_config('request.jwt.claim.member', 'false', false);

  v_event := public.fn_receive_channel_reservation(
    '10000000-0000-0000-0000-000000000001',
    'c0000000-0000-0000-0000-000000000001',
    'CH-1', 'booked', '{"guest":"runtime"}'::jsonb
  );
  IF v_event.status <> 'received' THEN
    RAISE EXCEPTION 'service-role channel event status was %', v_event.status;
  END IF;

  BEGIN
    PERFORM public.fn_receive_channel_reservation(
      '10000000-0000-0000-0000-000000000001',
      'c0000000-0000-0000-0000-000000000002',
      'CH-WRONG', 'booked', '{}'::jsonb
    );
    RAISE EXCEPTION 'cross-property channel connection was accepted';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'Channel connection does not belong to this property%' THEN
      RAISE;
    END IF;
  END;

  PERFORM set_config('request.jwt.claim.role', 'authenticated', false);
  BEGIN
    PERFORM public.fn_receive_channel_reservation(
      '10000000-0000-0000-0000-000000000001',
      'c0000000-0000-0000-0000-000000000001',
      'CH-NONMEMBER', 'booked', '{}'::jsonb
    );
    RAISE EXCEPTION 'non-member channel event was accepted';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'Not authorized%' THEN
      RAISE;
    END IF;
  END;

  PERFORM set_config('request.jwt.claim.member', 'true', false);
  v_event := public.fn_receive_channel_reservation(
    '10000000-0000-0000-0000-000000000001',
    'c0000000-0000-0000-0000-000000000001',
    'CH-1', 'booked', '{"guest":"runtime-updated"}'::jsonb
  );
  IF v_event.status <> 'received' OR v_event.payload ->> 'guest' <> 'runtime-updated' THEN
    RAISE EXCEPTION 'member channel retry did not update the existing event';
  END IF;

  SELECT count(*) INTO v_count
  FROM public.channel_reservation_events
  WHERE property_id = '10000000-0000-0000-0000-000000000001'
    AND external_reservation_id = 'CH-1';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'channel ingestion was not idempotent, got % rows', v_count;
  END IF;
END
$channel$;

-- ---------------------------------------------------------------------------
-- 6. Laundry folio RPC: narrow grants, in-house guard and atomic folio charge.
-- ---------------------------------------------------------------------------
DO $laundry$
DECLARE
  v_signature text := 'public.fn_create_laundry_order_with_folio(uuid,uuid,jsonb,text)';
  v_reservation_id uuid := '50000000-0000-0000-0000-000000000002';
  v_order jsonb;
  v_charge_count integer;
  v_order_count integer;
BEGIN
  IF to_regprocedure(v_signature) IS NULL THEN
    RAISE EXCEPTION 'laundry folio RPC signature was not applied';
  END IF;
  IF has_function_privilege('anon', v_signature, 'EXECUTE') THEN
    RAISE EXCEPTION 'anon still has EXECUTE on fn_create_laundry_order_with_folio';
  END IF;
  IF NOT has_function_privilege('authenticated', v_signature, 'EXECUTE') THEN
    RAISE EXCEPTION 'authenticated cannot execute fn_create_laundry_order_with_folio';
  END IF;
  IF NOT has_function_privilege('service_role', v_signature, 'EXECUTE') THEN
    RAISE EXCEPTION 'service_role cannot execute fn_create_laundry_order_with_folio';
  END IF;

  INSERT INTO public.reservations(id, property_id, room_id, status, guest_name, rate, arrival, departure) VALUES
    (v_reservation_id, '10000000-0000-0000-0000-000000000001',
     '40000000-0000-0000-0000-000000000002', 'checked-in', 'Laundry Guest', 250,
     DATE '2026-11-20', DATE '2026-11-22');

  BEGIN
    PERFORM public.fn_create_laundry_order_with_folio(
      '10000000-0000-0000-0000-000000000001',
      '50000000-0000-0000-0000-000000000001',
      '[{"name":"Shirt","qty":2,"unit_price":100}]'::jsonb,
      'should fail'
    );
    RAISE EXCEPTION 'laundry order was accepted for a non in-house reservation';
  EXCEPTION WHEN OTHERS THEN
    IF SQLERRM NOT LIKE 'Laundry folio charges can only be posted to an in-house guest.%' THEN
      RAISE;
    END IF;
  END;

  v_order := public.fn_create_laundry_order_with_folio(
    '10000000-0000-0000-0000-000000000001',
    v_reservation_id,
    '[{"name":"Shirt","qty":2,"unit_price":100}]'::jsonb,
    'runtime laundry'
  );

  IF (v_order #>> '{total}')::numeric <> 200 THEN
    RAISE EXCEPTION 'laundry total was %, expected 200', v_order #>> '{total}';
  END IF;
  IF v_order #>> '{status}' IS NULL OR v_order #>> '{order_id}' IS NULL THEN
    RAISE EXCEPTION 'laundry RPC did not return the persisted order';
  END IF;

  SELECT count(*) INTO v_order_count
  FROM public.laundry_orders
  WHERE property_id = '10000000-0000-0000-0000-000000000001'
    AND reservation_id = v_reservation_id;
  IF v_order_count <> 1 THEN
    RAISE EXCEPTION 'laundry order count was %, expected 1', v_order_count;
  END IF;

  SELECT count(*) INTO v_charge_count
  FROM public.folio_charges
  WHERE property_id = '10000000-0000-0000-0000-000000000001'
    AND reservation_id = v_reservation_id
    AND source = 'other'
    AND amount = 200
    AND description LIKE 'Laundry order%';
  IF v_charge_count <> 1 THEN
    RAISE EXCEPTION 'laundry folio charge count was %, expected 1', v_charge_count;
  END IF;
END
$laundry$;

\echo 'Phase 4 runtime SQL assertions passed.'
