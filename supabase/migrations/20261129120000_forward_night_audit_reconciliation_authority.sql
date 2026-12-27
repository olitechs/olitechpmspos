-- Forward-only Night Audit financial authority correction.
--
-- Decision D33 treats night audit as a financial boundary. The applied
-- fn_run_night_audit still derives revenue from pos_receipts.payment_method,
-- including the legacy 'room' tender value, instead of the Phase 4B
-- reconciliation authority. This migration redefines the same signature so the
-- close reads fn_phase4b_reconciliation_report totals for one Nairobi business
-- date and refuses to close while any reconciliation variance is non-zero.
--
-- Permission and operational blocker guards, the request signature, the
-- night_audits row shape, and the business-date advance are preserved. No
-- applied migration is edited, renamed, renumbered or replayed, and no table,
-- column, policy or business row changes.
--
-- Deployment note:
--   1. Apply after 20261129110000_... and after the Phase 4B reporting RPCs are
--      present in the target database.
--   2. The client call in src/components/modules/NightAudit.jsx is unchanged.
--   3. Re-run the disposable runtime assertions, then repeat the read-only
--      catalog inventory to confirm the narrow execution grants remain intact.

begin;

CREATE OR REPLACE FUNCTION public.fn_run_night_audit(p_property_id uuid, p_notes text DEFAULT NULL::text)
  RETURNS night_audits
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path TO 'public'
AS $function$
declare
  v_audit public.night_audits;
  v_date date;
  v_next date;
  v_open_shifts integer;
  v_pending integer;
  v_reconciliation jsonb;
  v_room_folio numeric := 0;
  v_pos_net numeric := 0;
  v_cash numeric := 0;
  v_card numeric := 0;
  v_mpesa numeric := 0;
  v_room numeric := 0;
  v_total numeric := 0;
  v_refunds numeric := 0;
  v_voids numeric := 0;
  v_discounts numeric := 0;
  v_count integer := 0;
  v_cashier_variance numeric := 0;
  v_room_variance numeric := 0;
  v_pos_tax_variance numeric := 0;
  v_split_variance numeric := 0;
begin
  if not public.fn_employee_has_permission(p_property_id,'back_office.reports.view') then
    raise exception 'Missing employee permission: back_office.reports.view';
  end if;
  if not (public.is_platform_owner() or public.property_role(p_property_id) in ('owner','admin','manager')
    or public.current_staff_role(p_property_id) in ('hotel_admin','super_admin','fb_manager')) then
    raise exception 'Manager access required.';
  end if;

  select business_date into v_date from public.property_business_dates where property_id=p_property_id for update;
  if v_date is null then
    v_date := (now() at time zone 'Africa/Nairobi')::date;
    insert into public.property_business_dates(property_id,business_date)
    values(p_property_id,v_date)
    on conflict(property_id) do nothing;
  end if;

  if exists(select 1 from public.night_audits where property_id=p_property_id and business_date=v_date and status='closed') then
    raise exception 'Night audit already completed for this business date.';
  end if;

  select count(*) into v_open_shifts from public.cashier_shifts where property_id=p_property_id and status='open';
  if v_open_shifts > 0 then raise exception 'Close all cashier shifts before running night audit.'; end if;

  select count(*) into v_pending from public.cashier_adjustments where property_id=p_property_id and status='pending';
  if v_pending > 0 then raise exception 'Resolve all pending cashier adjustments before night audit.'; end if;

  v_reconciliation := public.fn_phase4b_reconciliation_report(p_property_id, v_date, v_date);

  v_room_folio := coalesce((v_reconciliation #>> '{totals,room_folio_revenue}')::numeric, 0);
  v_pos_net := coalesce((v_reconciliation #>> '{totals,pos_net}')::numeric, 0);
  v_refunds := coalesce((v_reconciliation #>> '{totals,refunds}')::numeric, 0);
  v_voids := coalesce((v_reconciliation #>> '{totals,voids_excluded}')::numeric, 0);
  v_discounts := coalesce((v_reconciliation #>> '{totals,discounts}')::numeric, 0);
  v_count := coalesce((v_reconciliation #>> '{totals,posted_receipt_count}')::integer, 0);

  v_room_variance := coalesce((v_reconciliation #>> '{totals,room_revenue_variance}')::numeric, 0);
  v_pos_tax_variance := coalesce((v_reconciliation #>> '{totals,pos_tax_discount_variance}')::numeric, 0);
  v_split_variance := coalesce((v_reconciliation #>> '{totals,pos_split_tender_variance}')::numeric, 0);
  if abs(v_room_variance) > 0 or abs(v_pos_tax_variance) > 0 or abs(v_split_variance) > 0 then
    raise exception 'Night audit reconciliation variance must be zero: room %, pos tax/discount %, split tender %',
      v_room_variance, v_pos_tax_variance, v_split_variance;
  end if;

  -- Tender evidence comes from the reconciliation buckets themselves. Direct
  -- posted-receipt methods are added to split-receipt allocations; the legacy
  -- 'room' receipt method is not treated as accommodation revenue. Room revenue
  -- is the authoritative folio total plus any POS sale charged to the room.
  with posted as (
    select value as receipt
    from jsonb_array_elements(coalesce(v_reconciliation -> 'posted_receipts', '[]'::jsonb)) as x(value)
  ),
  split_receipts as (
    select receipt ->> 'id' as id
    from posted
    where lower(coalesce(receipt ->> 'payment_method', '')) = 'split'
  ),
  direct as (
    select
      coalesce(sum((receipt ->> 'total')::numeric) filter (where lower(coalesce(receipt ->> 'payment_method', '')) = 'cash'), 0) as cash,
      coalesce(sum((receipt ->> 'total')::numeric) filter (where lower(coalesce(receipt ->> 'payment_method', '')) = 'card'), 0) as card,
      coalesce(sum((receipt ->> 'total')::numeric) filter (where lower(coalesce(receipt ->> 'payment_method', '')) = 'mpesa'), 0) as mpesa,
      coalesce(sum((receipt ->> 'total')::numeric) filter (where lower(coalesce(receipt ->> 'payment_method', '')) = 'room'), 0) as room_pos
    from posted
  ),
  allocated as (
    select
      coalesce(sum((x.value ->> 'amount')::numeric) filter (where lower(coalesce(x.value ->> 'payment_method', '')) = 'cash'), 0) as cash,
      coalesce(sum((x.value ->> 'amount')::numeric) filter (where lower(coalesce(x.value ->> 'payment_method', '')) = 'card'), 0) as card,
      coalesce(sum((x.value ->> 'amount')::numeric) filter (where lower(coalesce(x.value ->> 'payment_method', '')) = 'mpesa'), 0) as mpesa
    from jsonb_array_elements(coalesce(v_reconciliation -> 'tender_allocations', '[]'::jsonb)) as x(value)
    where x.value ->> 'receipt_id' in (select id from split_receipts)
  )
  select
    round(direct.cash + allocated.cash, 2),
    round(direct.card + allocated.card, 2),
    round(direct.mpesa + allocated.mpesa, 2),
    round(v_room_folio + direct.room_pos, 2)
  into v_cash, v_card, v_mpesa, v_room
  from direct cross join allocated;

  v_total := round(v_pos_net + v_room_folio, 2);

  select coalesce(sum(variance), 0) into v_cashier_variance
  from public.cashier_shifts
  where property_id=p_property_id and status='closed'
    and (closed_at at time zone 'Africa/Nairobi')::date=v_date;

  v_next := v_date + 1;

  insert into public.night_audits(
    property_id,business_date,next_business_date,status,started_by,total_revenue,cash_revenue,
    card_revenue,mpesa_revenue,room_revenue,refunds,voids,discounts,transaction_count,
    cashier_variance,notes
  ) values(
    p_property_id,v_date,v_next,'closed',auth.uid(),v_total,v_cash,v_card,v_mpesa,v_room,
    v_refunds,v_voids,v_discounts,v_count,v_cashier_variance,p_notes
  ) returning * into v_audit;

  update public.property_business_dates
  set business_date=v_next,updated_at=now()
  where property_id=p_property_id;

  return v_audit;
end;
$function$
;

REVOKE ALL ON FUNCTION public.fn_run_night_audit(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_run_night_audit(uuid, text) TO authenticated, service_role;

commit;
