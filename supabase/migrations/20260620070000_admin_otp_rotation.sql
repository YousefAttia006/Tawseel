-- Migration: Admin OTP rotation function
-- admin_rotate_pickup_otp(p_delivery_id, p_reason) — generates a new OTP for a
-- delivery stuck in arriving_pickup (e.g. OTP was shared prematurely, store needs reset).
--
-- Safety constraints:
--   - Caller must be authenticated Admin
--   - Mandatory reason parameter (non-empty)
--   - Delivery must be in 'arriving_pickup' status
--   - Delivery must have an assigned Rider
--   - Does NOT force any status transition
--   - Old OTP is invalidated (overwritten atomically) before new OTP is written
--   - New OTP is 6-digit (product requirement)
--   - OTP is NOT returned in the response (Store-only visibility)
--   - Appends a safe audit delivery_event (OTP value never in event metadata)
-- MANUAL APPLY REQUIRED.

CREATE OR REPLACE FUNCTION admin_rotate_pickup_otp(
  p_delivery_id UUID,
  p_reason      TEXT DEFAULT ''
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_delivery  RECORD;
  v_new_otp   TEXT;
BEGIN
  IF v_caller_id IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'not_authenticated');
  END IF;

  IF NOT has_role(v_caller_id, 'admin') THEN
    RETURN json_build_object('ok', false, 'error', 'admin_role_required');
  END IF;

  IF p_reason IS NULL OR TRIM(p_reason) = '' THEN
    RETURN json_build_object('ok', false, 'error', 'reason_required');
  END IF;

  SELECT id, status, driver_user_id
  INTO   v_delivery
  FROM   deliveries
  WHERE  id = p_delivery_id
  FOR    UPDATE;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'error', 'delivery_not_found');
  END IF;

  IF v_delivery.status <> 'arriving_pickup' THEN
    RETURN json_build_object('ok', false, 'error', 'wrong_state',
      'current_status', v_delivery.status);
  END IF;

  IF v_delivery.driver_user_id IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'no_assigned_rider');
  END IF;

  -- Generate a new 6-digit numeric OTP (product requirement: 6 digits)
  v_new_otp := LPAD(FLOOR(RANDOM() * 1000000)::TEXT, 6, '0');

  -- Atomically overwrite old OTP — old OTP is immediately invalid
  UPDATE deliveries
  SET    pickup_otp = v_new_otp,
         pickup_otp_attempts = 0,
         updated_at = NOW()
  WHERE  id = p_delivery_id;

  -- Safe audit event — OTP value is never stored in event metadata
  INSERT INTO delivery_events (delivery_id, event_type, actor_id, metadata)
  VALUES (p_delivery_id, 'otp_rotated', v_caller_id,
          jsonb_build_object(
            'rotated_by', v_caller_id,
            'reason',     p_reason
          ));

  -- Return success WITHOUT the OTP — Store must read it from the delivery row
  RETURN json_build_object('ok', true,
    'message', 'OTP rotated. Store can view the new OTP from the order screen.');
END;
$$;

-- Admin role is checked inside the function; grant execute to authenticated
-- so the Supabase client can call it (role check is authoritative)
REVOKE EXECUTE ON FUNCTION admin_rotate_pickup_otp(UUID, TEXT) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION admin_rotate_pickup_otp(UUID, TEXT) TO authenticated;

COMMENT ON FUNCTION admin_rotate_pickup_otp(UUID, TEXT) IS
  'Admin-only: generates a new 6-digit pickup OTP for a delivery in arriving_pickup state. '
  'Invalidates old OTP atomically. OTP is NOT returned — Store reads from delivery row. '
  'Requires non-empty reason. Appends audit event without OTP value.';
