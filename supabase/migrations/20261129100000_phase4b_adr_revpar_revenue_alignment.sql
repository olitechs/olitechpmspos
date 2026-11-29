-- Phase 4B forward-only correction: align ADR/RevPAR with folio room revenue.
--
-- The corrected management report replaces room_revenue with authoritative folio
-- revenue, but inherited ADR/RevPAR from the reservation-rate base report. This
-- migration redefines the same signature so all three metrics use the same
-- numerator. Denominators remain the base report occupied/available room nights.
-- No applied migration is edited, renamed or renumbered; no table data is changed.

-- Deployment note:
--   1. Apply after 20261127120000_phase4b_reporting_permission_and_reconciliation.sql.
--   2. Re-run the applied-state preflight in docs/audit/PHASE4_GOVERNANCE_BASELINE.md.
--   3. Revoke/grant statements are repeated so a fresh and a corrected database
--      end with identical narrow authenticated-only execution rights.

CREATE OR REPLACE FUNCTION public.fn_phase4b_management_report(
  p_property_id uuid,
  p_from date,
  p_to date
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $function$
DECLARE
  v_base jsonb;
  v_room_folio numeric;
  v_room_payments numeric;
  v_room_payments_excluded numeric;
  v_pos_subtotal numeric;
  v_pos_posted_total numeric;
  v_pos_tax numeric;
  v_pos_discount numeric;
  v_refunds numeric;
  v_voids numeric;
  v_split_total numeric;
  v_split_allocated numeric;
  v_occupied_room_nights numeric := 0;
  v_available_room_nights numeric := 0;
  v_inventory jsonb;
BEGIN
  IF p_property_id IS NULL OR p_from IS NULL OR p_to IS NULL OR p_from > p_to THEN
    RAISE EXCEPTION 'Invalid reporting period' USING ERRCODE = '22023';
  END IF;

  IF NOT (public.is_platform_owner() OR public.is_member_of_property(p_property_id)) THEN
    RAISE EXCEPTION 'Not authorized' USING ERRCODE = '42501';
  END IF;

  IF NOT public.is_platform_owner()
     AND NOT public.fn_employee_has_permission(p_property_id, 'back_office.reports.view') THEN
    RAISE EXCEPTION 'Permission % is required', 'back_office.reports.view' USING ERRCODE = '42501';
  END IF;

  v_base := public.fn_management_report(p_property_id, p_from, p_to);
  v_occupied_room_nights := COALESCE((v_base -> 'hotel' ->> 'occupied_room_nights')::numeric, 0);
  v_available_room_nights := COALESCE((v_base -> 'hotel' ->> 'available_room_nights')::numeric, 0);

  -- Accommodation revenue is recognised from non-reversed room folio lines.
  -- Payments are counted only when they can be attributed to those room lines:
  -- direct allocations, or unallocated payments on room-only reservations.
  -- Other posted folio payments are reported separately so the variance stays
  -- like-for-like and is never silently netted against POS or restaurant sales.
  WITH room_charges AS (
    SELECT c.id, c.reservation_id, c.amount
    FROM public.folio_charges c
    WHERE c.property_id = p_property_id
      AND c.source = 'room'
      AND c.reversal_of_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.folio_charges reversal
        WHERE reversal.reversal_of_id = c.id
      )
      AND (c.created_at AT TIME ZONE 'Africa/Nairobi')::date BETWEEN p_from AND p_to
  ),
  mixed_reservations AS (
    SELECT DISTINCT c.reservation_id
    FROM public.folio_charges c
    WHERE c.property_id = p_property_id
      AND c.source <> 'room'
      AND c.reversal_of_id IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM public.folio_charges reversal
        WHERE reversal.reversal_of_id = c.id
      )
      AND c.reservation_id IN (SELECT reservation_id FROM room_charges)
  ),
  room_payments AS (
    SELECT p.amount
    FROM public.payments p
    WHERE p.property_id = p_property_id
      AND p.status = 'posted'
      AND (p.created_at AT TIME ZONE 'Africa/Nairobi')::date BETWEEN p_from AND p_to
      AND (
        p.folio_charge_id IN (SELECT id FROM room_charges)
        OR (
          p.folio_charge_id IS NULL
          AND p.reservation_id IN (SELECT reservation_id FROM room_charges)
          AND p.reservation_id NOT IN (SELECT reservation_id FROM mixed_reservations)
        )
      )
  ),
  excluded_payments AS (
    SELECT p.amount
    FROM public.payments p
    WHERE p.property_id = p_property_id
      AND p.status = 'posted'
      AND (p.created_at AT TIME ZONE 'Africa/Nairobi')::date BETWEEN p_from AND p_to
      AND p.reservation_id IN (SELECT reservation_id FROM room_charges)
      AND NOT (
        p.folio_charge_id IN (SELECT id FROM room_charges)
        OR (
          p.folio_charge_id IS NULL
          AND p.reservation_id NOT IN (SELECT reservation_id FROM mixed_reservations)
        )
      )
  )
  SELECT
    (SELECT COALESCE(SUM(amount), 0) FROM room_charges),
    (SELECT COALESCE(SUM(amount), 0) FROM room_payments),
    (SELECT COALESCE(SUM(amount), 0) FROM excluded_payments)
  INTO v_room_folio, v_room_payments, v_room_payments_excluded;

  -- POS totals come only from posted receipts. Voided receipts stay in a
  -- separate bucket and are never included in the posted total.
  SELECT
    COALESCE(SUM(r.subtotal), 0),
    COALESCE(SUM(r.total), 0),
    COALESCE(SUM(r.vat), 0),
    COALESCE(SUM(r.discount_amount), 0)
  INTO v_pos_subtotal, v_pos_posted_total, v_pos_tax, v_pos_discount
  FROM public.pos_receipts r
  WHERE r.property_id = p_property_id
    AND r.status = 'posted'
    AND (r.created_at AT TIME ZONE 'Africa/Nairobi')::date BETWEEN p_from AND p_to;

  SELECT COALESCE(SUM(f.amount), 0)
  INTO v_refunds
  FROM public.cashier_refunds f
  WHERE f.property_id = p_property_id
    AND (f.created_at AT TIME ZONE 'Africa/Nairobi')::date BETWEEN p_from AND p_to;

  SELECT COALESCE(SUM(r.total), 0)
  INTO v_voids
  FROM public.pos_receipts r
  WHERE r.property_id = p_property_id
    AND r.status = 'voided'
    AND (COALESCE(r.voided_at, r.created_at) AT TIME ZONE 'Africa/Nairobi')::date BETWEEN p_from AND p_to;

  SELECT COALESCE(SUM(r.total), 0)
  INTO v_split_total
  FROM public.pos_receipts r
  WHERE r.property_id = p_property_id
    AND r.status = 'posted'
    AND lower(COALESCE(r.payment_method, '')) = 'split'
    AND (r.created_at AT TIME ZONE 'Africa/Nairobi')::date BETWEEN p_from AND p_to;

  SELECT COALESCE(SUM(a.amount), 0)
  INTO v_split_allocated
  FROM public.pos_receipt_payments a
  JOIN public.pos_receipts r ON r.id = a.receipt_id
  WHERE a.property_id = p_property_id
    AND r.property_id = p_property_id
    AND r.status = 'posted'
    AND lower(COALESCE(r.payment_method, '')) = 'split'
    AND (r.created_at AT TIME ZONE 'Africa/Nairobi')::date BETWEEN p_from AND p_to;

  IF public.is_platform_owner()
     OR public.fn_employee_has_permission(p_property_id, 'stores.inventory.valuation.view') THEN
    v_inventory := jsonb_build_object(
      'valuation', round(COALESCE((
        SELECT SUM(p.current_stock * p.cost_price)
        FROM public.products p
        WHERE p.property_id = p_property_id
      ), 0), 2),
      'valuation_restricted', false
    );
  ELSE
    v_inventory := jsonb_build_object('valuation', NULL, 'valuation_restricted', true);
  END IF;

  RETURN coalesce(v_base, '{}'::jsonb) || jsonb_build_object(
    'hotel', coalesce(v_base -> 'hotel', '{}'::jsonb) || jsonb_build_object(
      'room_revenue', round(v_room_folio, 2),
      'room_folio_revenue', round(v_room_folio, 2),
      'room_posted_payments', round(v_room_payments, 2),
      'room_payments_excluded_from_variance', round(v_room_payments_excluded, 2),
      'room_revenue_variance', round(v_room_folio - v_room_payments, 2),
      'adr', CASE WHEN v_occupied_room_nights = 0 THEN 0 ELSE round(v_room_folio / v_occupied_room_nights, 2) END,
      'revpar', CASE WHEN v_available_room_nights = 0 THEN 0 ELSE round(v_room_folio / v_available_room_nights, 2) END
    ),
    'sales', coalesce(v_base -> 'sales', '{}'::jsonb) || jsonb_build_object(
      'pos_gross', round(v_pos_subtotal, 2),
      'pos_posted_total', round(v_pos_posted_total, 2),
      'pos_tax', round(v_pos_tax, 2),
      'discounts', round(v_pos_discount, 2),
      'refunds', round(v_refunds, 2),
      'voids_excluded', round(v_voids, 2),
      'pos_net', round(v_pos_posted_total - v_refunds, 2),
      'pos_tax_discount_variance', round(v_pos_posted_total - (v_pos_subtotal - v_pos_discount + v_pos_tax), 2),
      'pos_split_tender_total', round(v_split_total, 2),
      'pos_split_tender_allocated', round(v_split_allocated, 2),
      'pos_split_tender_variance', round(v_split_allocated - v_split_total, 2)
    ),
    'inventory', coalesce(v_base -> 'inventory', '{}'::jsonb) || v_inventory,
    'reconciliation', jsonb_build_object(
      'room_revenue_variance', round(v_room_folio - v_room_payments, 2),
      'room_payments_excluded_from_variance', round(v_room_payments_excluded, 2),
      'pos_tax_discount_variance', round(v_pos_posted_total - (v_pos_subtotal - v_pos_discount + v_pos_tax), 2),
      'pos_split_tender_variance', round(v_split_allocated - v_split_total, 2),
      'voids_excluded', round(v_voids, 2)
    )
  );
END
$function$;

REVOKE ALL ON FUNCTION public.fn_phase4b_management_report(uuid, date, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_phase4b_management_report(uuid, date, date) TO authenticated;

NOTIFY pgrst, 'reload schema';
