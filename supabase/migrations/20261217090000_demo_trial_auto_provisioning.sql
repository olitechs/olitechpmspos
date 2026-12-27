-- Automatically provision a seven-day trial for a public demo request.
-- Uses the existing properties/property_users/property_subscriptions model.
begin;

alter table public.demo_requests
  add column if not exists invited_user_id uuid references public.profiles(id),
  add column if not exists property_id uuid references public.properties(id),
  add column if not exists trial_started_at timestamptz,
  add column if not exists trial_ends_at timestamptz,
  add column if not exists provisioning_status text not null default 'pending'
    check (provisioning_status in ('pending','provisioned','failed')),
  add column if not exists provisioning_error text;

create unique index if not exists demo_requests_property_id_uidx
  on public.demo_requests(property_id)
  where property_id is not null;

create or replace function public.platform_provision_demo_trial(
  p_demo_request_id uuid,
  p_owner_user_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_request public.demo_requests%rowtype;
  v_property public.properties%rowtype;
  v_package public.property_package;
  v_plan text;
  v_start timestamptz := now();
  v_end timestamptz := now() + interval '7 days';
begin
  if coalesce(auth.jwt() ->> 'role', '') <> 'service_role' then
    raise exception 'Service role required.' using errcode = '42501';
  end if;

  select * into v_request
  from public.demo_requests
  where id = p_demo_request_id
  for update;

  if not found then
    raise exception 'Demo request not found.' using errcode = 'P0002';
  end if;

  if v_request.property_id is not null
     and v_request.provisioning_status = 'provisioned' then
    return jsonb_build_object(
      'property_id', v_request.property_id,
      'owner_user_id', v_request.invited_user_id,
      'trial_started_at', v_request.trial_started_at,
      'trial_ends_at', v_request.trial_ends_at,
      'already_provisioned', true
    );
  end if;

  if p_owner_user_id is null or not exists (
    select 1 from public.profiles where id = p_owner_user_id
  ) then
    raise exception 'Invited user profile is not ready.' using errcode = '23503';
  end if;

  v_package := case
    when v_request.requested_package = 'professional' then 'professional'::public.property_package
    when v_request.requested_package = 'enterprise' then 'professional'::public.property_package
    when v_request.requested_package = 'starter' then 'standard'::public.property_package
    else 'standard'::public.property_package
  end;

  v_plan := case v_package
    when 'professional' then 'professional'
    when 'premium' then 'premium'
    when 'standard' then 'standard'
    else 'starter'
  end;

  insert into public.properties (
    name, business_name, email, phone, status, package, created_by
  ) values (
    v_request.property_name,
    v_request.property_name,
    v_request.requester_email,
    v_request.contact_phone,
    'active',
    v_package,
    p_owner_user_id
  )
  returning * into v_property;

  insert into public.property_users(property_id, user_id, role)
  values (v_property.id, p_owner_user_id, 'owner')
  on conflict (property_id, user_id) do nothing;

  insert into public.property_subscriptions(
    property_id, plan_code, status, trial_ends_at,
    current_period_ends_at, grace_ends_at, enabled_modules,
    updated_by
  ) values (
    v_property.id, v_plan, 'trial', v_end,
    null, null, '{}', p_owner_user_id
  )
  on conflict (property_id) do update set
    plan_code = excluded.plan_code,
    status = 'trial',
    trial_ends_at = excluded.trial_ends_at,
    current_period_ends_at = null,
    grace_ends_at = null,
    updated_at = now(),
    updated_by = excluded.updated_by;

  update public.demo_requests
  set invited_user_id = p_owner_user_id,
      property_id = v_property.id,
      trial_started_at = v_start,
      trial_ends_at = v_end,
      provisioning_status = 'provisioned',
      provisioning_error = null,
      status = 'contacted',
      resolved_at = v_start
  where id = v_request.id;

  insert into public.audit_logs(
    actor_id, action, property_id, old_value, new_value
  ) values (
    p_owner_user_id,
    'demo_trial_auto_provisioned',
    v_property.id,
    jsonb_build_object('demo_request_id', v_request.id),
    jsonb_build_object(
      'subscription_status', 'trial',
      'plan_code', v_plan,
      'trial_started_at', v_start,
      'trial_ends_at', v_end,
      'duration_days', 7
    )
  );

  return jsonb_build_object(
    'property_id', v_property.id,
    'owner_user_id', p_owner_user_id,
    'trial_started_at', v_start,
    'trial_ends_at', v_end,
    'already_provisioned', false
  );
end;
$$;

revoke all on function public.platform_provision_demo_trial(uuid, uuid) from public, anon, authenticated;
grant execute on function public.platform_provision_demo_trial(uuid, uuid) to service_role;

drop function if exists public.admin_list_demo_requests();

create function public.admin_list_demo_requests()
returns table (
  id uuid,
  requester_name text,
  requester_email text,
  property_name text,
  contact_phone text,
  requested_package text,
  billing_cycle text,
  request_notes text,
  source text,
  status text,
  notification_status text,
  notification_error text,
  requested_at timestamptz,
  property_id uuid,
  invited_user_id uuid,
  trial_started_at timestamptz,
  trial_ends_at timestamptz,
  provisioning_status text,
  provisioning_error text
)
language sql
security definer
set search_path = public
stable
as $$
  select r.id, r.requester_name, r.requester_email, r.property_name,
    r.contact_phone, r.requested_package, r.billing_cycle, r.request_notes,
    r.source, r.status, r.notification_status, r.notification_error,
    r.requested_at, r.property_id, r.invited_user_id, r.trial_started_at,
    r.trial_ends_at, r.provisioning_status, r.provisioning_error
  from public.demo_requests r
  where public.is_platform_owner()
  order by r.requested_at desc
  limit 200;
$$;

revoke execute on function public.admin_list_demo_requests() from anon, public;
grant execute on function public.admin_list_demo_requests() to authenticated;

commit;
notify pgrst, 'reload schema';
