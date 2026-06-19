-- Migration: Backend geofence validation RPCs
-- validate_pickup_location  — driver must be within ~100m of store pickup point
-- validate_destination_location — rider must be within ~200m of delivery destination
--
-- Both RPCs use server-recorded Rider location from rider_locations table.
-- Client-supplied coordinates are NEVER trusted for authorization decisions.
-- Fail CLOSED on: missing stored location, stale location, poor accuracy, wrong state.
--
-- Returns JSON: { ok, reason, distance_m, threshold_m, error_ar }
-- MANUAL APPLY REQUIRED — depends on migration 20260620100000 (rider_locations table).

CREATE OR REPLACE FUNCTION validate_pickup_location(
  p_delivery_id UUID
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id      UUID := auth.uid();
  v_delivery       RECORD;
  v_rider_location RECORD;
  v_distance_m     NUMERIC;
  v_threshold_m    NUMERIC := 100;
  v_max_age_s      INTERVAL := INTERVAL '60 seconds';
  v_max_accuracy_m NUMERIC := 50;
BEGIN
  IF v_caller_id IS NULL THEN
    RETURN json_build_object('ok', false, 'reason', 'unauthorized',
      'error_ar', 'غير مصرح');
  END IF;

  SELECT d.driver_user_id,
         d.status,
         d.pickup_lat,
         d.pickup_lng
  INTO   v_delivery
  FROM   deliveries d
  WHERE  d.id = p_delivery_id;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'reason', 'not_found',
      'error_ar', 'الطلب غير موجود');
  END IF;

  IF v_delivery.driver_user_id IS DISTINCT FROM v_caller_id THEN
    RETURN json_build_object('ok', false, 'reason', 'not_assigned',
      'error_ar', 'لم يتم تعيينك لهذا الطلب');
  END IF;

  IF v_delivery.status NOT IN ('driver_accepted', 'arriving_pickup') THEN
    RETURN json_build_object('ok', false, 'reason', 'wrong_state',
      'error_ar', 'حالة الطلب لا تسمح بهذا الإجراء',
      'current_status', v_delivery.status);
  END IF;

  IF v_delivery.pickup_lat IS NULL OR v_delivery.pickup_lng IS NULL THEN
    RETURN json_build_object('ok', false, 'reason', 'missing_delivery_coordinates',
      'error_ar', 'إحداثيات نقطة الاستلام غير متوفرة');
  END IF;

  -- Load the most recent server-recorded Rider location
  SELECT rl.lat, rl.lng, rl.accuracy_m, rl.recorded_at
  INTO   v_rider_location
  FROM   rider_locations rl
  WHERE  rl.rider_user_id = v_caller_id
  ORDER  BY rl.recorded_at DESC
  LIMIT  1;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'reason', 'no_location',
      'error_ar', 'لم يتم تسجيل موقعك — تأكد من تفعيل خدمة الموقع');
  END IF;

  IF v_rider_location.recorded_at < NOW() - v_max_age_s THEN
    RETURN json_build_object('ok', false, 'reason', 'stale_location',
      'error_ar', 'بيانات موقعك قديمة — انتظر حتى يتم تحديث الموقع',
      'age_seconds', EXTRACT(EPOCH FROM NOW() - v_rider_location.recorded_at)::INT);
  END IF;

  IF v_rider_location.accuracy_m IS NOT NULL
     AND v_rider_location.accuracy_m > v_max_accuracy_m THEN
    RETURN json_build_object('ok', false, 'reason', 'inaccurate_location',
      'error_ar', 'دقة GPS غير كافية — انتظر لحظة وحاول مجدداً',
      'accuracy_m', v_rider_location.accuracy_m);
  END IF;

  v_distance_m := haversine_km(
    v_rider_location.lat::double precision,
    v_rider_location.lng::double precision,
    v_delivery.pickup_lat::double precision,
    v_delivery.pickup_lng::double precision
  ) * 1000;

  IF v_distance_m > v_threshold_m THEN
    RETURN json_build_object('ok', false, 'reason', 'outside_geofence',
      'error_ar', 'أنت بعيد عن نقطة الاستلام',
      'distance_m', ROUND(v_distance_m), 'threshold_m', v_threshold_m);
  END IF;

  RETURN json_build_object('ok', true, 'reason', 'inside_geofence',
    'distance_m', ROUND(v_distance_m), 'threshold_m', v_threshold_m);
END;
$$;

GRANT  EXECUTE ON FUNCTION validate_pickup_location(UUID) TO authenticated;
REVOKE EXECUTE ON FUNCTION validate_pickup_location(UUID) FROM anon;


CREATE OR REPLACE FUNCTION validate_destination_location(
  p_delivery_id UUID
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id      UUID := auth.uid();
  v_delivery       RECORD;
  v_rider_location RECORD;
  v_distance_m     NUMERIC;
  v_threshold_m    NUMERIC := 200;
  v_max_age_s      INTERVAL := INTERVAL '60 seconds';
  v_max_accuracy_m NUMERIC := 50;
BEGIN
  IF v_caller_id IS NULL THEN
    RETURN json_build_object('ok', false, 'reason', 'unauthorized',
      'error_ar', 'غير مصرح');
  END IF;

  SELECT d.driver_user_id,
         d.status,
         d.dropoff_lat,
         d.dropoff_lng
  INTO   v_delivery
  FROM   deliveries d
  WHERE  d.id = p_delivery_id;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'reason', 'not_found',
      'error_ar', 'الطلب غير موجود');
  END IF;

  IF v_delivery.driver_user_id IS DISTINCT FROM v_caller_id THEN
    RETURN json_build_object('ok', false, 'reason', 'not_assigned',
      'error_ar', 'لم يتم تعيينك لهذا الطلب');
  END IF;

  IF v_delivery.status <> 'en_route' THEN
    RETURN json_build_object('ok', false, 'reason', 'wrong_state',
      'error_ar', 'حالة الطلب لا تسمح بهذا الإجراء',
      'current_status', v_delivery.status);
  END IF;

  IF v_delivery.dropoff_lat IS NULL OR v_delivery.dropoff_lng IS NULL THEN
    RETURN json_build_object('ok', false, 'reason', 'missing_delivery_coordinates',
      'error_ar', 'إحداثيات موقع التسليم غير متوفرة');
  END IF;

  SELECT rl.lat, rl.lng, rl.accuracy_m, rl.recorded_at
  INTO   v_rider_location
  FROM   rider_locations rl
  WHERE  rl.rider_user_id = v_caller_id
  ORDER  BY rl.recorded_at DESC
  LIMIT  1;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'reason', 'no_location',
      'error_ar', 'لم يتم تسجيل موقعك — تأكد من تفعيل خدمة الموقع');
  END IF;

  IF v_rider_location.recorded_at < NOW() - v_max_age_s THEN
    RETURN json_build_object('ok', false, 'reason', 'stale_location',
      'error_ar', 'بيانات موقعك قديمة — انتظر حتى يتم تحديث الموقع',
      'age_seconds', EXTRACT(EPOCH FROM NOW() - v_rider_location.recorded_at)::INT);
  END IF;

  IF v_rider_location.accuracy_m IS NOT NULL
     AND v_rider_location.accuracy_m > v_max_accuracy_m THEN
    RETURN json_build_object('ok', false, 'reason', 'inaccurate_location',
      'error_ar', 'دقة GPS غير كافية — انتظر لحظة وحاول مجدداً',
      'accuracy_m', v_rider_location.accuracy_m);
  END IF;

  v_distance_m := haversine_km(
    v_rider_location.lat::double precision,
    v_rider_location.lng::double precision,
    v_delivery.dropoff_lat::double precision,
    v_delivery.dropoff_lng::double precision
  ) * 1000;

  IF v_distance_m > v_threshold_m THEN
    RETURN json_build_object('ok', false, 'reason', 'outside_geofence',
      'error_ar', 'أنت بعيد عن موقع التسليم',
      'distance_m', ROUND(v_distance_m), 'threshold_m', v_threshold_m);
  END IF;

  RETURN json_build_object('ok', true, 'reason', 'inside_geofence',
    'distance_m', ROUND(v_distance_m), 'threshold_m', v_threshold_m);
END;
$$;

GRANT  EXECUTE ON FUNCTION validate_destination_location(UUID) TO authenticated;
REVOKE EXECUTE ON FUNCTION validate_destination_location(UUID) FROM anon;

COMMENT ON FUNCTION validate_pickup_location(UUID) IS
  'Validates that the calling Rider is within 100 m of the pickup point using server-recorded GPS. Fails closed on missing/stale/inaccurate location. Depends on rider_locations table.';

COMMENT ON FUNCTION validate_destination_location(UUID) IS
  'Validates that the calling Rider is within 200 m of the destination using server-recorded GPS. Fails closed on missing/stale/inaccurate location. Depends on rider_locations table.';
