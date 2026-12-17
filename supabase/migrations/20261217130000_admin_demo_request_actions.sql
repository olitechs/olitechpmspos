-- Platform-owner actions for public homepage demo enquiries.
-- The demo_requests table remains service-role-only; admins mutate status
-- through this narrowly scoped SECURITY DEFINER RPC.
BEGIN;

CREATE OR REPLACE FUNCTION public.admin_update_demo_request_status(
  p_request_id uuid,
  p_status text
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.is_platform_owner() THEN
    RAISE EXCEPTION 'Only the platform owner can manage demo requests.'
      USING ERRCODE = '42501';
  END IF;

  IF p_status IS NULL OR p_status NOT IN ('pending', 'contacted', 'closed') THEN
    RAISE EXCEPTION 'Invalid demo request status.'
      USING ERRCODE = '22023';
  END IF;

  UPDATE public.demo_requests
  SET
    status = p_status,
    resolved_at = CASE
      WHEN p_status = 'closed' THEN COALESCE(resolved_at, now())
      ELSE NULL
    END
  WHERE id = p_request_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Demo request not found.'
      USING ERRCODE = 'P0002';
  END IF;

  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_update_demo_request_status(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.admin_update_demo_request_status(uuid, text) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
