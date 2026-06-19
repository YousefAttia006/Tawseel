-- Migration: Backend geofence validation RPCs
-- validate_pickup_location  — driver must be within ~100m of store pickup point
-- validate_destination_location — rider must be within ~200m of delivery destination
--
-- Both RPCs return JSON:  { ok: boolean, distance_m: number, threshold_m: number }
-- The client reads `ok` to allow/deny the status transition.
-- MANUAL APPLY REQUIRED.

CREATE OR REPLACE FUNCTION validate_pickup_location(
  p_delivery_id UUID,
  p_lat         NUMERIC,
  p_lng         NUMERIC
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id  UUID := auth.uid();
  v_delivery   RECORD;
  v_distance_m NUMERIC;
  v_threshold  NUMERIC := 100; -- metres
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT d.driver_user_id,
         d.status,
         d.pickup_latitude,
         d.pickup_longitude
  INTO   v_delivery
  FROM   deliveries d
  WHERE  d.id = p_delivery_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Delivery not found';
  END IF;

  IF v_delivery.driver_user_id IS DISTINCT FROM v_caller_id THEN
    RAISE EXCEPTION 'Not authorised';
  END IF;

  IF v_delivery.status NOT IN ('arriving_pickup', 'driver_accepted') THEN
    RAISE EXCEPTION 'Delivery is not in a state that requires pickup validation (status: %)', v_delivery.status;
  END IF;

  IF v_delivery.pickup_latitude IS NULL OR v_delivery.pickup_longitude IS NULL THEN
    -- No coordinates stored — allow transition (legacy or missing data)
    RETURN json_build_object('ok', true, 'distance_m', null, 'threshold_m', v_threshold, 'note', 'no_pickup_coords');
  END IF;

  -- haversine_km returns km; convert to metres
  v_distance_m := haversine_km(
    p_lat, p_lng,
    v_delivery.pickup_latitude::NUMERIC,
    v_delivery.pickup_longitude::NUMERIC
  ) * 1000;

  RETURN json_build_object(
    'ok',          v_distance_m <= v_threshold,
    'distance_m',  ROUND(v_distance_m),
    'threshold_m', v_threshold
  );
END;
$$;

GRANT EXECUTE ON FUNCTION validate_pickup_location(UUID, NUMERIC, NUMERIC) TO authenticated;


CREATE OR REPLACE FUNCTION validate_destination_location(
  p_delivery_id UUID,
  p_lat         NUMERIC,
  p_lng         NUMERIC
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id  UUID := auth.uid();
  v_delivery   RECORD;
  v_distance_m NUMERIC;
  v_threshold  NUMERIC := 200; -- metres
BEGIN
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT d.driver_user_id,
         d.status,
         d.destination_latitude,
         d.destination_longitude
  INTO   v_delivery
  FROM   deliveries d
  WHERE  d.id = p_delivery_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Delivery not found';
  END IF;

  IF v_delivery.driver_user_id IS DISTINCT FROM v_caller_id THEN
    RAISE EXCEPTION 'Not authorised';
  END IF;

  IF v_delivery.status <> 'en_route' THEN
    RAISE EXCEPTION 'Delivery is not en_route (status: %)', v_delivery.status;
  END IF;

  IF v_delivery.destination_latitude IS NULL OR v_delivery.destination_longitude IS NULL THEN
    RETURN json_build_object('ok', true, 'distance_m', null, 'threshold_m', v_threshold, 'note', 'no_dest_coords');
  END IF;

  v_distance_m := haversine_km(
    p_lat, p_lng,
    v_delivery.destination_latitude::NUMERIC,
    v_delivery.destination_longitude::NUMERIC
  ) * 1000;

  RETURN json_build_object(
    'ok',          v_distance_m <= v_threshold,
    'distance_m',  ROUND(v_distance_m),
    'threshold_m', v_threshold
  );
END;
$$;

GRANT EXECUTE ON FUNCTION validate_destination_location(UUID, NUMERIC, NUMERIC) TO authenticated;

COMMENT ON FUNCTION validate_pickup_location(UUID, NUMERIC, NUMERIC) IS
  'Validates that the calling driver is within 100 m of the pickup point. Returns {ok, distance_m, threshold_m}.';

COMMENT ON FUNCTION validate_destination_location(UUID, NUMERIC, NUMERIC) IS
  'Validates that the calling driver is within 200 m of the destination. Returns {ok, distance_m, threshold_m}.';
