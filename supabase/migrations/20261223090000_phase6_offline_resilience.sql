-- OliTechs PMS+POS - Phase 6 offline-first resilience: idempotent operation inbox
-- and context verification RPCs.
--
-- ADDITIVE ONLY: new table + new functions. No existing table, column, RLS
-- policy or function is dropped or renumbered. Required migrations:
--   20261117180000_subscription_entitlement_engine.sql (fn_property_entitlement)
-- and the existing property membership helpers.
--
-- Design notes:
--   * The browser outbox sends a stable operation UUID. The receipt table has
--     a unique (property_id, operation_id) key so replay/retry returns the
--     original result instead of applying the operation a second time.
--   * A receipt is bound to the authenticated user + property. Reusing an
--     operation UUID from a different account returns a conflict and never
--     leaks the original payload/result.
--   * Financial/ledger operations are not silently accepted offline:
--       - draft operations are durably recorded in the server inbox and
--         returned with applied=false (the online workflow still performs
--         the authoritative write),
--       - payment intents are always returned as unverified unless a future
--         trusted server payment handler explicitly confirms them (this
--         function never sets payment_status = 'confirmed'),
--       - online-only financial/allocation operations return a conflict.
--   * RLS: authenticated users may read receipts for properties they belong
--     to; writes happen only through the security-definer RPC.

begin;

create table if not exists public.offline_operation_receipts (
  id uuid primary key default gen_random_uuid(),
  property_id uuid not null references public.properties(id) on delete cascade,
  operation_id uuid not null,
  user_id uuid not null references auth.users(id) on delete cascade,
  module text not null,
  operation_type text not null,
  policy text not null,
  payload jsonb not null default '{}'::jsonb,
  client_created_at timestamptz,
  outcome text not null,
  code text,
  message text,
  payment_status text,
  result jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint offline_operation_receipts_property_operation_key unique (property_id, operation_id)
);

create index if not exists offline_operation_receipts_property_created_idx
  on public.offline_operation_receipts (property_id, created_at desc);
create index if not exists offline_operation_receipts_user_idx
  on public.offline_operation_receipts (user_id);

alter table public.offline_operation_receipts enable row level security;
alter table public.offline_operation_receipts force row level security;

revoke all on table public.offline_operation_receipts from public, anon, authenticated;
grant select on table public.offline_operation_receipts to authenticated;
grant all on table public.offline_operation_receipts to service_role;

drop policy if exists offline_operation_receipts_select_member on public.offline_operation_receipts;
create policy offline_operation_receipts_select_member
  on public.offline_operation_receipts
  for select
  to authenticated
  using (
    public.is_platform_owner()
    or public.is_member_of_property(property_id)
  );

-- ---------------------------------------------------------------------------
-- fn_offline_context: probe used to verify backend + auth + active property.
-- Returns JSON (never trusts a client-supplied role/permission).
-- ---------------------------------------------------------------------------
create or replace function public.fn_offline_context(p_property_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_property public.properties;
  v_entitlement jsonb;
  v_role text;
begin
  if v_uid is null then
    return jsonb_build_object(
      'ok', false, 'code', 'AUTH_REQUIRED',
      'message', 'Authentication is required to verify offline access.',
      'transient', false
    );
  end if;

  if p_property_id is null then
    return jsonb_build_object(
      'ok', false, 'code', 'CONTEXT_INVALID',
      'message', 'Property id is required.',
      'transient', false
    );
  end if;

  if not (public.is_platform_owner() or public.is_member_of_property(p_property_id)) then
    return jsonb_build_object(
      'ok', false, 'code', 'FORBIDDEN',
      'message', 'Not authorized for this property.',
      'transient', false
    );
  end if;

  select * into v_property from public.properties where id = p_property_id;
  if v_property.id is null then
    return jsonb_build_object(
      'ok', false, 'code', 'PROPERTY_NOT_FOUND',
      'message', 'Property not found.',
      'transient', false
    );
  end if;

  begin
    v_entitlement := public.fn_property_entitlement(p_property_id);
    v_role := public.property_role(p_property_id);
  exception when others then
    return jsonb_build_object(
      'ok', false, 'code', 'ENTITLEMENT_CHECK_FAILED',
      'message', 'Property entitlement could not be verified.',
      'transient', true
    );
  end;

  if coalesce((v_entitlement ->> 'allowed')::boolean, false) is not true then
    return jsonb_build_object(
      'ok', false, 'code', 'FORBIDDEN',
      'message', 'Property access is suspended or not active.',
      'entitlement_state', v_entitlement ->> 'state',
      'transient', false
    );
  end if;

  return jsonb_build_object(
    'ok', true,
    'user_id', v_uid,
    'property_id', p_property_id,
    'property_status', v_property.status,
    'role', coalesce(v_role, ''),
    'allowed', true,
    'entitlement_state', v_entitlement ->> 'state',
    'server_time', now()
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- fn_apply_offline_operation: idempotent, tenant-validated sync endpoint.
-- ---------------------------------------------------------------------------
create or replace function public.fn_apply_offline_operation(
  p_property_id uuid,
  p_operation_id uuid,
  p_module text,
  p_operation_type text,
  p_payload jsonb default '{}'::jsonb,
  p_client_created_at timestamptz default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_existing public.offline_operation_receipts;
  v_entitlement jsonb;
  v_policy text;
  v_outcome text;
  v_code text := null;
  v_message text := null;
  v_payment_status text := null;
  v_result jsonb;
  v_receipt_id uuid;
begin
  if v_uid is null then
    raise exception 'Authentication is required for offline sync.' using errcode = '42501';
  end if;

  if p_property_id is null or p_operation_id is null then
    raise exception 'Property id and operation id are required.' using errcode = '22023';
  end if;

  if p_module is null or btrim(p_module) = '' or p_operation_type is null or btrim(p_operation_type) = '' then
    raise exception 'Operation module and type are required.' using errcode = '22023';
  end if;

  if p_payload is not null and jsonb_typeof(p_payload) <> 'object' then
    raise exception 'Operation payload must be a JSON object.' using errcode = '22023';
  end if;

  if not (public.is_platform_owner() or public.is_member_of_property(p_property_id)) then
    raise exception 'Not authorized for this property.' using errcode = '42501';
  end if;

  v_entitlement := public.fn_property_entitlement(p_property_id);
  if coalesce((v_entitlement ->> 'allowed')::boolean, false) is not true then
    raise exception 'Property access is suspended or not active.' using errcode = '42501';
  end if;

  -- Serialise concurrent retries for the same operation id within the property.
  perform pg_advisory_xact_lock(
    hashtextextended(p_property_id::text || ':' || p_operation_id::text, 0)
  );

  select * into v_existing
  from public.offline_operation_receipts
  where property_id = p_property_id and operation_id = p_operation_id
  limit 1;

  if v_existing.id is not null then
    if v_existing.user_id <> v_uid then
      return jsonb_build_object(
        'ok', false,
        'outcome', 'conflict',
        'code', 'operation_id_reused',
        'message', 'This operation id is already recorded for another session.',
        'retrying', false
      );
    end if;
    -- Idempotent replay: return the original authoritative result with a
    -- duplicate marker so the client can mark the op synced without re-applying.
    return v_existing.result || jsonb_build_object(
      'ok', (v_existing.outcome = 'synced'),
      'outcome', case when v_existing.outcome = 'synced' then 'duplicate' else v_existing.outcome end,
      'original_outcome', v_existing.outcome,
      'duplicate', true,
      'code', coalesce(v_existing.code, v_existing.result ->> 'code'),
      'message', coalesce(v_existing.message, v_existing.result ->> 'message'),
      'payment_status', v_existing.payment_status,
      'operation_id', p_operation_id,
      'property_id', p_property_id
    );
  end if;

  -- Classification mirrors src/offline/operationCatalog.js. Unknown types are
  -- rejected; ONLINE_ONLY financial/allocation operations surface a conflict
  -- so the client never treats them as applied offline.
  if p_operation_type in (
    'pos.order.draft',
    'pos.table.session.draft',
    'pos.kds.status',
    'housekeeping.room.status',
    'housekeeping.task.note',
    'reservation.draft',
    'guest.lookup.cache',
    'inventory.count.draft',
    'folio.draft',
    'report.export.request'
  ) then
    v_policy := 'draft';
    v_outcome := 'synced';
    v_result := jsonb_build_object(
      'ok', true,
      'outcome', 'synced',
      'applied', false,
      'recorded', true,
      'draft', true,
      'policy', v_policy,
      'operation_id', p_operation_id,
      'property_id', p_property_id,
      'note', 'Draft recorded on the server inbox. Authoritative operational/financial writes remain online-only.'
    );
  elsif p_operation_type = 'pos.payment.intent' then
    v_policy := 'payment_verification';
    v_outcome := 'unverified';
    v_code := 'PAYMENT_NOT_CONFIRMED';
    v_message := 'Payment intent recorded but not confirmed. It must be verified online before it is reported as paid.';
    v_payment_status := 'unverified';
    v_result := jsonb_build_object(
      'ok', false,
      'outcome', 'unverified',
      'applied', false,
      'recorded', true,
      'payment_status', 'unverified',
      'requires_confirmation', true,
      'policy', v_policy,
      'code', v_code,
      'message', v_message,
      'operation_id', p_operation_id,
      'property_id', p_property_id
    );
  elsif p_operation_type in (
    'inventory.adjustment',
    'folio.posting',
    'reservation.change'
  ) then
    v_policy := 'online_only';
    v_outcome := 'conflict';
    v_code := 'requires_online_authoritative';
    v_message := 'This operation requires an online authoritative server workflow and was not applied.';
    v_result := jsonb_build_object(
      'ok', false,
      'outcome', 'conflict',
      'applied', false,
      'code', v_code,
      'message', v_message,
      'policy', v_policy,
      'operation_id', p_operation_id,
      'property_id', p_property_id
    );
  else
    v_policy := 'unknown';
    v_outcome := 'failed';
    v_code := 'offline_operation_not_permitted';
    v_message := 'This operation type is not allowed through the offline sync endpoint.';
    v_result := jsonb_build_object(
      'ok', false,
      'outcome', 'failed',
      'applied', false,
      'code', v_code,
      'message', v_message,
      'policy', v_policy,
      'operation_id', p_operation_id,
      'property_id', p_property_id
    );
  end if;

  insert into public.offline_operation_receipts (
    property_id, operation_id, user_id, module, operation_type, policy,
    payload, client_created_at, outcome, code, message, payment_status, result
  ) values (
    p_property_id, p_operation_id, v_uid, btrim(p_module), btrim(p_operation_type), v_policy,
    coalesce(p_payload, '{}'::jsonb), p_client_created_at, v_outcome, v_code, v_message, v_payment_status, v_result
  )
  returning id into v_receipt_id;

  return v_result || jsonb_build_object('receipt_id', v_receipt_id);
end;
$$;

revoke all on function public.fn_offline_context(uuid) from public, anon;
grant execute on function public.fn_offline_context(uuid) to authenticated, service_role;

revoke all on function public.fn_apply_offline_operation(uuid, uuid, text, text, jsonb, timestamptz) from public, anon;
grant execute on function public.fn_apply_offline_operation(uuid, uuid, text, text, jsonb, timestamptz) to authenticated, service_role;

notify pgrst, 'reload schema';

commit;
