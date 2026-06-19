-- Migration: Backend-authoritative Rider state recovery
-- get_rider_active_state() — returns the rider's current authoritative state from DB.
-- Called by DriverDashboard on mount / reconnect to restore correct UI state
-- without trusting client-side localStorage or component state.
--
-- Returns JSON with: active_delivery (full row or null), driver_status, is_online
-- MANUAL APPLY REQUIRED.
--
-- CORRECTED: uses pickup_lat/lng and dropoff_lat/lng (not pickup_latitude/destination_latitude).
-- pickup_otp is NOT returned — it is Store-only and must not be sent to the Rider.

CREATE OR REPLACE FUNCTION get_rider_active_state()
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id     UUID := auth.uid();
  v_driver        RECORD;
  v_delivery      RECORD;
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  -- Load driver profile (confirms caller is a driver)
  SELECT dp.is_online,
         dp.driver_status,
         dp.approval_status
  INTO   v_driver
  FROM   driver_profiles dp
  WHERE  dp.user_id = v_caller_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Driver profile not found';
  END IF;

  IF v_driver.approval_status <> 'approved' THEN
    RETURN json_build_object(
      'is_online',       false,
      'driver_status',   v_driver.driver_status,
      'active_delivery', null
    );
  END IF;

  -- Load the active delivery (if any) — statuses that constitute "active"
  SELECT d.id,
         d.status,
         d.payout_amount,
         d.pickup_address,
         d.dropoff_address,
         d.pickup_lat,
         d.pickup_lng,
         d.dropoff_lat,
         d.dropoff_lng,
         d.store_user_id,
         d.created_at,
         d.picked_up_at
         -- pickup_otp deliberately excluded: Store-only, must not reach Rider
  INTO   v_delivery
  FROM   deliveries d
  WHERE  d.driver_user_id = v_caller_id
    AND  d.status IN ('driver_accepted', 'arriving_pickup', 'picked_up', 'en_route')
  ORDER  BY d.updated_at DESC
  LIMIT  1;

  IF NOT FOUND THEN
    RETURN json_build_object(
      'is_online',       v_driver.is_online,
      'driver_status',   v_driver.driver_status,
      'active_delivery', null
    );
  END IF;

  RETURN json_build_object(
    'is_online',      v_driver.is_online,
    'driver_status',  v_driver.driver_status,
    'active_delivery', json_build_object(
      'id',            v_delivery.id,
      'status',        v_delivery.status,
      'payout_amount', v_delivery.payout_amount,
      'pickup_address', v_delivery.pickup_address,
      'dropoff_address', v_delivery.dropoff_address,
      'pickup_lat',    v_delivery.pickup_lat,
      'pickup_lng',    v_delivery.pickup_lng,
      'dropoff_lat',   v_delivery.dropoff_lat,
      'dropoff_lng',   v_delivery.dropoff_lng,
      'store_user_id', v_delivery.store_user_id,
      'created_at',    v_delivery.created_at,
      'picked_up_at',  v_delivery.picked_up_at
    )
  );
END;
$$;

GRANT  EXECUTE ON FUNCTION get_rider_active_state() TO authenticated;
REVOKE EXECUTE ON FUNCTION get_rider_active_state() FROM anon;

COMMENT ON FUNCTION get_rider_active_state() IS
  'Returns the backend-authoritative rider state: is_online, driver_status, and active delivery (if any). '
  'pickup_otp is excluded from the response — Store-only field. '
  'Call on app resume/reconnect to restore UI state.';
