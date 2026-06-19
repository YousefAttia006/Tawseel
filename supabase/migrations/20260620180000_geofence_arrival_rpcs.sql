-- =============================================================================
-- TW-002: Backend-authoritative geofence arrival flow
-- Version : 20260620180000
-- Depends : 20260620100000 (rider_locations), 20260620050000 (validate_* helpers),
--           20260619000000 (direct picked_up write block), haversine_km()
--
-- Adds:
--   * suspicious-movement columns on rider_locations
--   * hardened record_rider_location (accuracy required/bounded, approval, assignment,
--     rate limit, speed/jump detection, suspicious flag)
--   * rider_arrive_pickup / rider_arrive_destination transition RPCs (lock, validate,
--     transition, append one event, commit once)
--   * RLS that blocks drivers from writing arriving_pickup/en_route/delivered directly,
--     forcing those transitions through the validated SECURITY DEFINER RPCs.
-- =============================================================================

-- ─── 1. Suspicious-movement evidence columns ─────────────────────────────────
ALTER TABLE public.rider_locations
  ADD COLUMN IF NOT EXISTS suspicious           BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS distance_from_prev_m NUMERIC NULL,
  ADD COLUMN IF NOT EXISTS seconds_since_prev   NUMERIC NULL,
  ADD COLUMN IF NOT EXISTS speed_kmh            NUMERIC NULL;

-- ─── 2. Hardened record_rider_location ───────────────────────────────────────
CREATE OR REPLACE FUNCTION record_rider_location(
  p_lat        DOUBLE PRECISION,
  p_lng        DOUBLE PRECISION,
  p_accuracy_m NUMERIC DEFAULT NULL,
  p_delivery_id UUID   DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id      UUID := auth.uid();
  v_max_accuracy_m CONSTANT NUMERIC := 50;
  v_min_interval_s CONSTANT NUMERIC := 1;
  v_suspicious_kmh CONSTANT NUMERIC := 200;
  v_prev           RECORD;
  v_dist_m         NUMERIC := NULL;
  v_secs           NUMERIC := NULL;
  v_speed          NUMERIC := NULL;
  v_suspicious     BOOLEAN := FALSE;
BEGIN
  IF v_caller_id IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'not_authenticated');
  END IF;

  -- Coordinate range validation
  IF p_lat NOT BETWEEN -90 AND 90 OR p_lng NOT BETWEEN -180 AND 180 THEN
    RETURN json_build_object('ok', false, 'error', 'invalid_coordinates');
  END IF;

  -- Accuracy required, positive, and bounded
  IF p_accuracy_m IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'accuracy_required');
  END IF;
  IF p_accuracy_m <= 0 THEN
    RETURN json_build_object('ok', false, 'error', 'accuracy_not_positive');
  END IF;
  IF p_accuracy_m > v_max_accuracy_m THEN
    RETURN json_build_object('ok', false, 'error', 'inaccurate_location',
      'accuracy_m', p_accuracy_m);
  END IF;

  -- Must be an approved Rider
  IF NOT EXISTS (
    SELECT 1 FROM driver_profiles
    WHERE user_id = v_caller_id AND approval_status = 'approved'
  ) THEN
    RETURN json_build_object('ok', false, 'error', 'not_an_approved_rider');
  END IF;

  -- If a delivery is supplied, the caller must be the assigned Rider
  IF p_delivery_id IS NOT NULL THEN
    IF NOT EXISTS (
      SELECT 1 FROM deliveries
      WHERE id = p_delivery_id AND driver_user_id = v_caller_id
    ) THEN
      RETURN json_build_object('ok', false, 'error', 'not_assigned');
    END IF;
  END IF;

  -- Previous fix → rate limit + movement classification
  SELECT lat, lng, recorded_at
  INTO   v_prev
  FROM   rider_locations
  WHERE  rider_user_id = v_caller_id
  ORDER  BY recorded_at DESC
  LIMIT  1;

  IF FOUND THEN
    v_secs := EXTRACT(EPOCH FROM (NOW() - v_prev.recorded_at));
    -- Rate limit: ignore writes that arrive faster than the minimum interval
    IF v_secs < v_min_interval_s THEN
      RETURN json_build_object('ok', true, 'reason', 'rate_limited', 'recorded', false);
    END IF;
    v_dist_m := haversine_km(v_prev.lat, v_prev.lng, p_lat, p_lng) * 1000;
    IF v_secs > 0 THEN
      v_speed := (v_dist_m / v_secs) * 3.6;  -- km/h
      v_suspicious := v_speed > v_suspicious_kmh;
    ELSE
      v_suspicious := v_dist_m > 50;
    END IF;
  END IF;

  INSERT INTO public.rider_locations
    (rider_user_id, delivery_id, lat, lng, accuracy_m,
     suspicious, distance_from_prev_m, seconds_since_prev, speed_kmh)
  VALUES
    (v_caller_id, p_delivery_id, p_lat, p_lng, p_accuracy_m,
     v_suspicious, v_dist_m, v_secs, v_speed);

  RETURN json_build_object('ok', true, 'recorded', true, 'suspicious', v_suspicious);
END;
$$;

GRANT  EXECUTE ON FUNCTION record_rider_location(DOUBLE PRECISION, DOUBLE PRECISION, NUMERIC, UUID) TO authenticated;
REVOKE EXECUTE ON FUNCTION record_rider_location(DOUBLE PRECISION, DOUBLE PRECISION, NUMERIC, UUID) FROM anon;

-- ─── 3. Internal: validated-arrival helper ───────────────────────────────────
-- Loads the latest server-recorded fix and checks freshness/accuracy/suspicion/
-- radius against a target point. Returns NULL reason when valid; else a reason code.
CREATE OR REPLACE FUNCTION _check_rider_proximity(
  p_rider_id   UUID,
  p_target_lat DOUBLE PRECISION,
  p_target_lng DOUBLE PRECISION,
  p_radius_m   NUMERIC
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_loc        RECORD;
  v_max_age_s  CONSTANT INTERVAL := INTERVAL '60 seconds';
  v_max_acc_m  CONSTANT NUMERIC := 50;
  v_distance_m NUMERIC;
BEGIN
  SELECT lat, lng, accuracy_m, recorded_at, suspicious
  INTO   v_loc
  FROM   rider_locations
  WHERE  rider_user_id = p_rider_id
  ORDER  BY recorded_at DESC
  LIMIT  1;

  IF NOT FOUND THEN
    RETURN json_build_object('reason', 'no_location');
  END IF;
  IF v_loc.recorded_at < NOW() - v_max_age_s THEN
    RETURN json_build_object('reason', 'stale_location');
  END IF;
  IF v_loc.accuracy_m IS NULL OR v_loc.accuracy_m > v_max_acc_m THEN
    RETURN json_build_object('reason', 'inaccurate_location');
  END IF;
  IF v_loc.suspicious THEN
    RETURN json_build_object('reason', 'suspicious_location');
  END IF;

  v_distance_m := haversine_km(v_loc.lat, v_loc.lng, p_target_lat, p_target_lng) * 1000;
  IF v_distance_m > p_radius_m THEN
    RETURN json_build_object('reason', 'outside_geofence',
      'distance_m', ROUND(v_distance_m), 'threshold_m', p_radius_m);
  END IF;

  RETURN json_build_object('reason', NULL,
    'distance_m', ROUND(v_distance_m), 'threshold_m', p_radius_m);
END;
$$;

-- ─── 4. rider_arrive_pickup ──────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION rider_arrive_pickup(p_delivery_id UUID)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_delivery  RECORD;
  v_chk       JSON;
  v_reason    TEXT;
BEGIN
  IF v_caller_id IS NULL THEN
    RETURN json_build_object('ok', false, 'reason', 'unauthorized');
  END IF;

  SELECT id, driver_user_id, status, pickup_lat, pickup_lng
  INTO   v_delivery
  FROM   deliveries
  WHERE  id = p_delivery_id
  FOR    UPDATE;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'reason', 'not_found');
  END IF;
  IF v_delivery.driver_user_id IS DISTINCT FROM v_caller_id THEN
    RETURN json_build_object('ok', false, 'reason', 'not_assigned');
  END IF;
  IF v_delivery.status NOT IN ('driver_accepted', 'arriving_pickup') THEN
    RETURN json_build_object('ok', false, 'reason', 'wrong_state',
      'current_status', v_delivery.status);
  END IF;
  IF v_delivery.pickup_lat IS NULL OR v_delivery.pickup_lng IS NULL THEN
    RETURN json_build_object('ok', false, 'reason', 'missing_delivery_coordinates');
  END IF;

  v_chk := _check_rider_proximity(v_caller_id, v_delivery.pickup_lat, v_delivery.pickup_lng, 100);
  v_reason := v_chk->>'reason';
  IF v_reason IS NOT NULL THEN
    RETURN json_build_object('ok', false, 'reason', v_reason,
      'distance_m', v_chk->'distance_m', 'threshold_m', v_chk->'threshold_m');
  END IF;

  -- Idempotent: already at/after arrival
  IF v_delivery.status = 'arriving_pickup' THEN
    RETURN json_build_object('ok', true, 'reason', 'already_arrived');
  END IF;

  UPDATE deliveries
  SET    status = 'arriving_pickup', arrived_pickup_at = NOW(), updated_at = NOW()
  WHERE  id = p_delivery_id;

  INSERT INTO order_status_history (delivery_id, status, changed_by)
  VALUES (p_delivery_id, 'arriving_pickup', v_caller_id);

  PERFORM append_delivery_event(p_delivery_id, 'arriving_pickup',
    json_build_object('source', 'rider_arrive_pickup', 'distance_m', v_chk->'distance_m')::jsonb);

  RETURN json_build_object('ok', true, 'reason', 'arrived',
    'distance_m', v_chk->'distance_m');
END;
$$;

GRANT  EXECUTE ON FUNCTION rider_arrive_pickup(UUID) TO authenticated;
REVOKE EXECUTE ON FUNCTION rider_arrive_pickup(UUID) FROM anon;

-- ─── 5. rider_arrive_destination ─────────────────────────────────────────────
-- Transitions picked_up → en_route after validating dropoff proximity.
-- Reaching en_route is the trusted gate that complete_delivery_atomic relies on.
CREATE OR REPLACE FUNCTION rider_arrive_destination(p_delivery_id UUID)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_delivery  RECORD;
  v_chk       JSON;
  v_reason    TEXT;
BEGIN
  IF v_caller_id IS NULL THEN
    RETURN json_build_object('ok', false, 'reason', 'unauthorized');
  END IF;

  SELECT id, driver_user_id, status, dropoff_lat, dropoff_lng
  INTO   v_delivery
  FROM   deliveries
  WHERE  id = p_delivery_id
  FOR    UPDATE;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'reason', 'not_found');
  END IF;
  IF v_delivery.driver_user_id IS DISTINCT FROM v_caller_id THEN
    RETURN json_build_object('ok', false, 'reason', 'not_assigned');
  END IF;
  IF v_delivery.status NOT IN ('picked_up', 'en_route') THEN
    RETURN json_build_object('ok', false, 'reason', 'wrong_state',
      'current_status', v_delivery.status);
  END IF;
  IF v_delivery.dropoff_lat IS NULL OR v_delivery.dropoff_lng IS NULL THEN
    RETURN json_build_object('ok', false, 'reason', 'missing_delivery_coordinates');
  END IF;

  v_chk := _check_rider_proximity(v_caller_id, v_delivery.dropoff_lat, v_delivery.dropoff_lng, 200);
  v_reason := v_chk->>'reason';
  IF v_reason IS NOT NULL THEN
    RETURN json_build_object('ok', false, 'reason', v_reason,
      'distance_m', v_chk->'distance_m', 'threshold_m', v_chk->'threshold_m');
  END IF;

  IF v_delivery.status = 'en_route' THEN
    RETURN json_build_object('ok', true, 'reason', 'already_arrived');
  END IF;

  UPDATE deliveries
  SET    status = 'en_route', updated_at = NOW()
  WHERE  id = p_delivery_id;

  INSERT INTO order_status_history (delivery_id, status, changed_by)
  VALUES (p_delivery_id, 'en_route', v_caller_id);

  PERFORM append_delivery_event(p_delivery_id, 'arrived_destination',
    json_build_object('source', 'rider_arrive_destination', 'distance_m', v_chk->'distance_m')::jsonb);

  RETURN json_build_object('ok', true, 'reason', 'arrived',
    'distance_m', v_chk->'distance_m');
END;
$$;

GRANT  EXECUTE ON FUNCTION rider_arrive_destination(UUID) TO authenticated;
REVOKE EXECUTE ON FUNCTION rider_arrive_destination(UUID) FROM anon;

-- ─── 6. Block direct driver writes of geofenced states ───────────────────────
-- Extends the existing OTP-bypass guard. Drivers may no longer write
-- arriving_pickup, en_route, or delivered directly — those transitions must go
-- through the validated SECURITY DEFINER RPCs above (which bypass RLS).
-- complete_delivery_atomic still requires en_route, which is now only reachable
-- via the geofence-validated rider_arrive_destination — so completion is gated.
DROP POLICY IF EXISTS "Drivers can update assigned deliveries" ON public.deliveries;

CREATE POLICY "Drivers can update assigned deliveries"
ON public.deliveries
FOR UPDATE
TO authenticated
USING  (auth.uid() = driver_user_id)
WITH CHECK (
  auth.uid() = driver_user_id
  AND status::text NOT IN ('picked_up', 'arriving_pickup', 'en_route', 'delivered')
);

COMMENT ON FUNCTION rider_arrive_pickup(UUID) IS
  'Backend-authoritative pickup arrival: validates server-recorded GPS proximity (100m), '
  'freshness, accuracy and non-suspicious movement, then transitions to arriving_pickup.';
COMMENT ON FUNCTION rider_arrive_destination(UUID) IS
  'Backend-authoritative destination arrival: validates dropoff proximity (200m) then '
  'transitions picked_up→en_route. en_route is the trusted precondition for completion.';
