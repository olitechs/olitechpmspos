-- Allow the platform owner to retry a failed/missed automatic demo trial.
-- The existing service-role path remains available to public-demo-request.
BEGIN;

CREATE OR REPLACE FUNCTION public.platform_provision_demo_trial(
  p_demo_request_id uuid,
  p_owner_user_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_request public.demo_requests%ROWTYPE;
  v_property public.properties%ROWTYPE;
  v_package public.property_package;
  v_plan text;
  v_owner_user_id uuid;
  v_actor_id uuid;
  v_start timestamptz := now();
  v_end timestamptz := now() + interval '7 days';
BEGIN
  IF coalesce(auth.jwt() ->> 'role', '') <> 'service_role'
     AND NOT public.is_platform_owner() THEN
    RAISE EXCEPTION 'Only the platform owner or service role can provision a demo trial.'
      USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_request
  FROM public.demo_requests
  WHERE id = p_demo_request_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Demo request not found.' USING ERRCODE = 'P0002';
  END IF;

  IF v_request.property_id IS NOT NULL
     AND v_request.provisioning_status = 'provisioned' THEN
    RETURN jsonb_build_object(
      'property_id', v_request.property_id,
      'owner_user_id', v_request.invited_user_id,
      'trial_started_at', v_request.trial_started_at,
      'trial_ends_at', v_request.trial_ends_at,
      'already_provisioned', true
    );
  END IF;

  -- Resolve the invited account by the enquiry email when an admin retries
  -- a request whose original auto-provisioning did not save invited_user_id.
  SELECT u.id INTO v_owner_user_id
  FROM auth.users u
  WHERE lower(u.email) = lower(v_request.requester_email)
    AND (p_owner_user_id IS NULL OR u.id = p_owner_user_id)
  ORDER BY u.created_at DESC
  LIMIT 1;

  IF v_owner_user_id IS NULL THEN
    RAISE EXCEPTION 'No OliTechs user account was found for this enquiry email. The visitor must receive and accept an account invitation before the trial can be activated.'
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.profiles p WHERE p.id = v_owner_user_id) THEN
    RAISE EXCEPTION 'The visitor account exists, but its profile is not ready yet. Retry shortly.'
      USING ERRCODE = '23503';
  END IF;

  v_package := CASE
    WHEN v_request.requested_package = 'professional' THEN 'professional'::public.property_package
    WHEN v_request.requested_package = 'enterprise' THEN 'professional'::public.property_package
    WHEN v_request.requested_package = 'starter' THEN 'standard'::public.property_package
    ELSE 'standard'::public.property_package
  END;

  v_plan := CASE v_package
    WHEN 'professional' THEN 'professional'
    WHEN 'premium' THEN 'premium'
    WHEN 'standard' THEN 'standard'
    ELSE 'starter'
  END;

  IF v_request.property_id IS NOT NULL THEN
    SELECT * INTO v_property
    FROM public.properties
    WHERE id = v_request.property_id
    FOR UPDATE;

    IF NOT FOUND OR v_property.created_by IS DISTINCT FROM v_owner_user_id THEN
      RAISE EXCEPTION 'The property linked to this enquiry does not belong to the invited owner.'
        USING ERRCODE = '23514';
    END IF;
  ELSE
    INSERT INTO public.properties (
      name, business_name, email, phone, status, package, created_by
    ) VALUES (
      v_request.property_name,
      v_request.property_name,
      v_request.requester_email,
      v_request.contact_phone,
      'active',
      v_package,
      v_owner_user_id
    )
    RETURNING * INTO v_property;
  END IF;

  INSERT INTO public.property_users(property_id, user_id, role)
  VALUES (v_property.id, v_owner_user_id, 'owner')
  ON CONFLICT (property_id, user_id) DO NOTHING;

  INSERT INTO public.property_subscriptions(
    property_id, plan_code, status, trial_ends_at,
    current_period_ends_at, grace_ends_at, enabled_modules,
    updated_by
  ) VALUES (
    v_property.id, v_plan, 'trial', v_end,
    NULL, NULL, '{}', v_owner_user_id
  )
  ON CONFLICT (property_id) DO UPDATE SET
    plan_code = EXCLUDED.plan_code,
    status = 'trial',
    trial_ends_at = EXCLUDED.trial_ends_at,
    current_period_ends_at = NULL,
    grace_ends_at = NULL,
    updated_at = now(),
    updated_by = EXCLUDED.updated_by;

  v_actor_id := CASE WHEN public.is_platform_owner() THEN auth.uid() ELSE v_owner_user_id END;

  UPDATE public.demo_requests
  SET invited_user_id = v_owner_user_id,
      property_id = v_property.id,
      trial_started_at = v_start,
      trial_ends_at = v_end,
      provisioning_status = 'provisioned',
      provisioning_error = NULL,
      status = 'contacted',
      resolved_at = v_start
  WHERE id = v_request.id;

  INSERT INTO public.audit_logs(
    actor_id, action, property_id, old_value, new_value
  ) VALUES (
    v_actor_id,
    'demo_trial_manually_activated',
    v_property.id,
    jsonb_build_object('demo_request_id', v_request.id),
    jsonb_build_object(
      'subscription_status', 'trial',
      'plan_code', v_plan,
      'trial_started_at', v_start,
      'trial_ends_at', v_end,
      'duration_days', 7,
      'activated_by_platform_admin', public.is_platform_owner()
    )
  );

  RETURN jsonb_build_object(
    'property_id', v_property.id,
    'owner_user_id', v_owner_user_id,
    'trial_started_at', v_start,
    'trial_ends_at', v_end,
    'already_provisioned', false
  );
END;
$$;

REVOKE ALL ON FUNCTION public.platform_provision_demo_trial(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.platform_provision_demo_trial(uuid, uuid) TO authenticated, service_role;

COMMIT;
NOTIFY pgrst, 'reload schema';
