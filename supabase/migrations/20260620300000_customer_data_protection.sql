-- =============================================================================
-- Migration: Customer data protection — pre-OTP safe driver view (Group 8 / TA-008)
-- Version  : 20260620300000
-- Depends  : 20260619010000 (lifecycle columns), 20260620050000 (geofence RPCs)
--
-- Confirmed defect:
--   DriverDashboard.tsx called supabase.from('deliveries').select('*') to load
--   the active delivery. This returns customer_phone, exact dropoff coordinates,
--   and private notes to the Rider BEFORE OTP verification (i.e. before 'picked_up').
--   UI-side field hiding is insufficient — the database response itself contained
--   private customer data.
--
-- Fix:
--   get_active_delivery_safe RPC returns a driver-role-appropriate field set:
--   - Before OTP (status < picked_up): excludes customer_phone, exact dropoff,
--     private customer notes.
--   - After OTP (status >= picked_up): returns full fields needed for navigation
--     and completion.
--   RLS on the deliveries table still applies; this RPC is an additional layer.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.get_active_delivery_safe()
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_delivery  RECORD;
  v_result    JSONB;
BEGIN
  IF v_caller_id IS NULL THEN
    RETURN json_build_object('ok', false, 'reason', 'unauthorized');
  END IF;

  -- Find the active delivery for this Rider
  SELECT * INTO v_delivery
  FROM deliveries
  WHERE driver_user_id = v_caller_id
    AND status NOT IN ('delivered', 'cancelled')
  ORDER BY updated_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', true, 'delivery', NULL);
  END IF;

  -- ── Post-OTP: Rider has picked up the order — full navigation data ────────
  IF v_delivery.status IN ('picked_up', 'en_route', 'delivered') THEN
    v_result := jsonb_build_object(
      'id',                  v_delivery.id,
      'status',              v_delivery.status,
      'store_user_id',       v_delivery.store_user_id,
      'driver_user_id',      v_delivery.driver_user_id,
      'pickup_address',      v_delivery.pickup_address,
      'pickup_lat',          v_delivery.pickup_lat,
      'pickup_lng',          v_delivery.pickup_lng,
      'dropoff_address',     v_delivery.dropoff_address,
      'dropoff_lat',         v_delivery.dropoff_lat,
      'dropoff_lng',         v_delivery.dropoff_lng,
      'customer_phone',      v_delivery.customer_phone,   -- revealed post-OTP
      'notes',               v_delivery.notes,
      'payout_amount',       v_delivery.payout_amount,
      'store_total_amount',  v_delivery.store_total_amount,
      'rider_earning_amount',v_delivery.rider_earning_amount,
      'platform_fee_amount', v_delivery.platform_fee_amount,
      'cash_amount',         v_delivery.cash_amount,
      'vehicle_type',        v_delivery.vehicle_type,
      'arrived_pickup_at',   v_delivery.arrived_pickup_at,
      'arrived_dropoff_at',  v_delivery.arrived_dropoff_at,
      'picked_up_at',        v_delivery.picked_up_at,
      'delivered_at',        v_delivery.delivered_at,
      'expected_dropoff_at', v_delivery.expected_dropoff_at,
      'payment_status',      v_delivery.payment_status,
      'created_at',          v_delivery.created_at,
      'updated_at',          v_delivery.updated_at,
      'otp_revealed',        true
    );
  ELSE
    -- ── Pre-OTP: safe fields only — no customer PII ───────────────────────
    -- Statuses: pending, finding_driver, driver_accepted, arriving_pickup
    -- Dropoff coordinates returned as approximate (truncated to 2 decimal places
    -- which is ~1 km precision — enough to estimate distance/earnings but not
    -- to navigate to the exact customer address).
    v_result := jsonb_build_object(
      'id',                    v_delivery.id,
      'status',                v_delivery.status,
      'store_user_id',         v_delivery.store_user_id,
      'driver_user_id',        v_delivery.driver_user_id,
      'pickup_address',        v_delivery.pickup_address,    -- store pickup: safe
      'pickup_lat',            v_delivery.pickup_lat,
      'pickup_lng',            v_delivery.pickup_lng,
      -- Approximate destination area (no exact address or coordinates)
      'dropoff_area',          split_part(COALESCE(v_delivery.dropoff_address, ''), ',', 2),
      'dropoff_lat_approx',    ROUND(CAST(COALESCE(v_delivery.dropoff_lat, 0) AS NUMERIC), 2),
      'dropoff_lng_approx',    ROUND(CAST(COALESCE(v_delivery.dropoff_lng, 0) AS NUMERIC), 2),
      -- Financial info: safe to show (Rider accepted the job knowing these)
      'payout_amount',         v_delivery.payout_amount,
      'store_total_amount',    v_delivery.store_total_amount,
      'rider_earning_amount',  v_delivery.rider_earning_amount,
      'platform_fee_amount',   v_delivery.platform_fee_amount,
      'cash_amount',           v_delivery.cash_amount,
      'vehicle_type',          v_delivery.vehicle_type,
      -- Lifecycle timestamps
      'arrived_pickup_at',     v_delivery.arrived_pickup_at,
      'expected_pickup_at',    v_delivery.expected_pickup_at,
      'pickup_grace_deadline', v_delivery.pickup_grace_deadline,
      'store_response',        v_delivery.store_response,
      'payment_status',        v_delivery.payment_status,
      'created_at',            v_delivery.created_at,
      'updated_at',            v_delivery.updated_at,
      -- Explicitly excluded:
      -- customer_phone, dropoff_address, dropoff_lat, dropoff_lng, notes
      'otp_revealed',          false
    );
  END IF;

  RETURN json_build_object('ok', true, 'delivery', v_result);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_active_delivery_safe() FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.get_active_delivery_safe() TO authenticated;

-- =============================================================================
-- SQL test stubs (Docker unavailable — non-executable comments)
-- =============================================================================

-- TEST SUITE: customer data protection
--
-- Test 1: pre-OTP status (arriving_pickup) — customer_phone excluded
--   AS authenticated_driver:
--   SELECT get_active_delivery_safe();
--   → delivery.customer_phone must be NULL or absent from JSON
--   → delivery.dropoff_address must be absent
--   → delivery.dropoff_lat must be absent (dropoff_lat_approx present instead)
--   → delivery.otp_revealed must be false
--
-- Test 2: post-OTP status (picked_up) — customer_phone included
--   UPDATE deliveries SET status='picked_up' WHERE driver_user_id=$R;
--   SELECT get_active_delivery_safe();
--   → delivery.customer_phone = $PHONE (present and correct)
--   → delivery.dropoff_lat = exact value (present)
--   → delivery.otp_revealed = true
--
-- Test 3: non-Rider cannot get another Rider's delivery
--   AS authenticated_store_user:
--   SELECT get_active_delivery_safe();
--   → delivery = NULL (store is not driver_user_id of any delivery)
--
-- Test 4: unauthenticated → 'unauthorized'
