-- Migration: Admin OTP rotation function
-- admin_rotate_pickup_otp(p_delivery_id) — generates a new OTP for a delivery
-- that is stuck in arriving_pickup (e.g. OTP was shared prematurely, store needs reset).
--
-- Safety constraints:
--   - Caller must have admin role
--   - Delivery must be in 'arriving_pickup' status
--   - Does NOT force any status transition
--   - Appends a delivery_event for audit trail
-- MANUAL APPLY REQUIRED.

CREATE OR REPLACE FUNCTION admin_rotate_pickup_otp(p_delivery_id UUID)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id  UUID := auth.uid();
  v_delivery   RECORD;
  v_new_otp    TEXT;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  IF NOT has_role(v_caller_id, 'admin') THEN
    RAISE EXCEPTION 'Admin role required';
  END IF;

  SELECT id, status, pickup_otp
  INTO   v_delivery
  FROM   deliveries
  WHERE  id = p_delivery_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Delivery not found';
  END IF;

  IF v_delivery.status <> 'arriving_pickup' THEN
    RAISE EXCEPTION 'OTP rotation only allowed in arriving_pickup state (current: %)', v_delivery.status;
  END IF;

  -- Generate a new 4-digit numeric OTP
  v_new_otp := LPAD(FLOOR(RANDOM() * 10000)::TEXT, 4, '0');

  UPDATE deliveries
  SET    pickup_otp = v_new_otp,
         updated_at = NOW()
  WHERE  id = p_delivery_id;

  -- Audit trail
  INSERT INTO delivery_events (delivery_id, event_type, actor_id, metadata)
  VALUES (p_delivery_id, 'otp_rotated', v_caller_id,
          json_build_object('rotated_by', v_caller_id, 'reason', 'admin_rotation'))
  ON CONFLICT DO NOTHING;

  RETURN json_build_object('ok', true, 'new_otp', v_new_otp);
END;
$$;

-- Admin only — no authenticated grant (admins have admin role checked inside)
REVOKE EXECUTE ON FUNCTION admin_rotate_pickup_otp(UUID) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION admin_rotate_pickup_otp(UUID) TO authenticated;

COMMENT ON FUNCTION admin_rotate_pickup_otp(UUID) IS
  'Admin-only: generates a new 4-digit pickup OTP for a delivery stuck in arriving_pickup. No status transition is forced. Appends a delivery_event for audit.';
