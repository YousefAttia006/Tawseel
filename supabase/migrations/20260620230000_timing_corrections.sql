-- =============================================================================
-- Migration: Correct timing model for pickup/dropoff grace periods
-- Version  : 20260620230000
-- Depends  : 20260619010000 (lifecycle columns), 20260620210000 (grace/appeal)
--
-- CORRECTIONS:
--   A. Pickup 5-minute grace must be based on expected_pickup_at (set at
--      acceptance), NOT on arrived_pickup_at + 5min.
--      old: pickup_grace_deadline = arrived_pickup_at + 5min  ← WRONG
--      new: pickup_grace_deadline = expected_pickup_at + 5min, set by trigger
--           when status becomes 'driver_accepted'. rider_arrive_pickup only
--           records arrived_pickup_at; grace deadline is immutable after that.
--
--   B. Destination 7-minute grace must be based on expected_dropoff_at (set at
--      pickup), NOT on arrived_dropoff_at + 7min.
--      old: dropoff_grace_deadline = arrived_dropoff_at + 7min  ← WRONG
--      new: dropoff_grace_deadline = expected_dropoff_at + 7min, set by trigger
--           when status becomes 'picked_up'. rider_arrive_destination only
--           records arrived_dropoff_at; grace deadline is immutable after that.
--
--   C. Store 2-minute response timeout must record 'no_response', not 'arrived'.
--      'arrived' means Store confirmed the Rider was there.
--      'no_response' means the Store did not respond — a distinct, auditable state.
--
--   D. Rider arrive_pickup/destination functions updated to not overwrite
--      the pre-set grace deadlines.
-- =============================================================================

-- ─── 0. haversine_km helper (idempotent — also defined remotely in 20260620020000) ──
-- Redefine with NUMERIC return type (baseline had double precision — must DROP first).
DROP FUNCTION IF EXISTS public.haversine_km(double precision, double precision, double precision, double precision);
CREATE OR REPLACE FUNCTION haversine_km(
  lat1 DOUBLE PRECISION, lng1 DOUBLE PRECISION,
  lat2 DOUBLE PRECISION, lng2 DOUBLE PRECISION
)
RETURNS NUMERIC
LANGUAGE plpgsql
IMMUTABLE
STRICT
AS $$
DECLARE
  R    CONSTANT NUMERIC := 6371; -- Earth radius in km
  dlat NUMERIC := RADIANS(lat2 - lat1);
  dlng NUMERIC := RADIANS(lng2 - lng1);
  a    NUMERIC;
BEGIN
  a := SIN(dlat / 2)^2
       + COS(RADIANS(lat1)) * COS(RADIANS(lat2)) * SIN(dlng / 2)^2;
  RETURN R * 2 * ASIN(SQRT(a));
END;
$$;

-- ─── A. Add 'no_response' to store_response allowed values ──────────────────
-- Drop the old constraint and recreate with the new value.
ALTER TABLE public.deliveries
  DROP CONSTRAINT IF EXISTS deliveries_store_response_check;

ALTER TABLE public.deliveries
  ADD CONSTRAINT deliveries_store_response_check
  CHECK (store_response IN ('arrived', 'not_arrived', 'order_not_ready', 'no_response'));

-- ─── B. Trigger: set pickup ETA at acceptance ─────────────────────────────────
-- Fires when delivery transitions to driver_accepted.
-- Uses haversine_km (defined in earlier migration) + driver's last known position.
-- 30 km/h = safe estimate for motorbike in urban Egypt.
-- If rider position is unavailable, defaults to 20-minute estimate.
CREATE OR REPLACE FUNCTION trg_set_pickup_eta()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_rider_lat    DOUBLE PRECISION;
  v_rider_lng    DOUBLE PRECISION;
  v_dist_km      NUMERIC;
  v_travel_s     NUMERIC;
  v_eta_at       TIMESTAMPTZ;
  AVG_SPEED_KMH  CONSTANT NUMERIC := 30;
  DEFAULT_SECS   CONSTANT NUMERIC := 1200; -- 20 minutes fallback
BEGIN
  -- Only fire on driver_accepted transition
  IF NEW.status IS DISTINCT FROM 'driver_accepted' THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'driver_accepted' THEN
    RETURN NEW; -- idempotent: already set
  END IF;

  -- Pickup coordinates must exist
  IF NEW.pickup_lat IS NULL OR NEW.pickup_lng IS NULL THEN
    v_travel_s := DEFAULT_SECS;
  ELSIF NEW.driver_user_id IS NULL THEN
    v_travel_s := DEFAULT_SECS;
  ELSE
    -- Get rider's last known position
    SELECT current_lat, current_lng
    INTO   v_rider_lat, v_rider_lng
    FROM   driver_profiles
    WHERE  user_id = NEW.driver_user_id;

    IF v_rider_lat IS NULL OR v_rider_lng IS NULL THEN
      v_travel_s := DEFAULT_SECS;
    ELSE
      v_dist_km  := haversine_km(v_rider_lat, v_rider_lng, NEW.pickup_lat, NEW.pickup_lng);
      -- Minimum 3-minute travel time even for very close riders
      v_travel_s := GREATEST(180, (v_dist_km / AVG_SPEED_KMH) * 3600);
    END IF;
  END IF;

  v_eta_at := NOW() + (v_travel_s || ' seconds')::interval;

  -- Set expected_pickup_at and pickup_grace_deadline = ETA + 5 min.
  -- These are immutable once set; rider_arrive_pickup must NOT overwrite them.
  NEW.expected_pickup_at    := v_eta_at;
  NEW.pickup_grace_deadline := v_eta_at + INTERVAL '5 minutes';

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_set_pickup_eta ON public.deliveries;
CREATE TRIGGER trg_set_pickup_eta
  BEFORE UPDATE ON public.deliveries
  FOR EACH ROW
  WHEN (NEW.status = 'driver_accepted')
  EXECUTE FUNCTION trg_set_pickup_eta();

-- ─── C. Trigger: set dropoff ETA at pickup ────────────────────────────────────
-- Fires when delivery transitions to picked_up.
-- Uses haversine from pickup to dropoff + same 30 km/h estimate.
-- dropoff_grace_deadline = expected_dropoff_at + 7 minutes (HIDDEN from rider).
CREATE OR REPLACE FUNCTION trg_set_dropoff_eta()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_dist_km     NUMERIC;
  v_travel_s    NUMERIC;
  v_eta_at      TIMESTAMPTZ;
  AVG_SPEED_KMH CONSTANT NUMERIC := 30;
  DEFAULT_SECS  CONSTANT NUMERIC := 1500; -- 25-minute fallback
BEGIN
  IF NEW.status IS DISTINCT FROM 'picked_up' THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'picked_up' THEN
    RETURN NEW; -- idempotent
  END IF;

  IF NEW.pickup_lat  IS NULL OR NEW.pickup_lng  IS NULL OR
     NEW.dropoff_lat IS NULL OR NEW.dropoff_lng IS NULL THEN
    v_travel_s := DEFAULT_SECS;
  ELSE
    v_dist_km  := haversine_km(NEW.pickup_lat, NEW.pickup_lng, NEW.dropoff_lat, NEW.dropoff_lng);
    v_travel_s := GREATEST(180, (v_dist_km / AVG_SPEED_KMH) * 3600);
  END IF;

  v_eta_at := NOW() + (v_travel_s || ' seconds')::interval;

  -- expected_dropoff_at is visible to Store/Admin for tracking.
  -- dropoff_grace_deadline is HIDDEN from the Rider — it is stored only for
  -- Admin late-detection; the client never displays it.
  NEW.expected_dropoff_at    := v_eta_at;
  NEW.dropoff_grace_deadline := v_eta_at + INTERVAL '7 minutes';

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_set_dropoff_eta ON public.deliveries;
CREATE TRIGGER trg_set_dropoff_eta
  BEFORE UPDATE ON public.deliveries
  FOR EACH ROW
  WHEN (NEW.status = 'picked_up')
  EXECUTE FUNCTION trg_set_dropoff_eta();

-- ─── D. rider_arrive_pickup: REMOVE grace deadline setting ────────────────────
-- Grace deadline is already set by the acceptance trigger above.
-- rider_arrive_pickup must ONLY record arrived_pickup_at — not reset the deadline.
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

  SELECT id, driver_user_id, status, pickup_lat, pickup_lng, pickup_grace_deadline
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

  IF v_delivery.status = 'arriving_pickup' THEN
    RETURN json_build_object('ok', true, 'reason', 'already_arrived');
  END IF;

  -- Record actual arrival time only. Grace deadline was set at acceptance
  -- and must NOT be overwritten here.
  UPDATE deliveries
  SET    status             = 'arriving_pickup',
         arrived_pickup_at  = NOW(),
         updated_at         = NOW()
  WHERE  id = p_delivery_id;

  INSERT INTO order_status_history (delivery_id, status, changed_by)
  VALUES (p_delivery_id, 'arriving_pickup', v_caller_id);

  PERFORM append_delivery_event(p_delivery_id, 'arriving_pickup',
    json_build_object(
      'source',               'rider_arrive_pickup',
      'distance_m',           v_chk->'distance_m',
      'is_late',              CASE WHEN v_delivery.pickup_grace_deadline IS NOT NULL
                                   THEN NOW() > v_delivery.pickup_grace_deadline
                                   ELSE NULL END,
      'pickup_grace_deadline', v_delivery.pickup_grace_deadline
    )::jsonb);

  RETURN json_build_object('ok', true, 'reason', 'arrived',
    'distance_m', v_chk->'distance_m',
    'is_late', CASE WHEN v_delivery.pickup_grace_deadline IS NOT NULL
                    THEN NOW() > v_delivery.pickup_grace_deadline
                    ELSE NULL END);
END;
$$;

GRANT  EXECUTE ON FUNCTION rider_arrive_pickup(UUID) TO authenticated;
REVOKE EXECUTE ON FUNCTION rider_arrive_pickup(UUID) FROM anon;

-- ─── E. rider_arrive_destination: REMOVE grace deadline setting ───────────────
-- Grace deadline is set by the picked_up trigger above.
-- rider_arrive_destination records arrived_dropoff_at only.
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

  SELECT id, driver_user_id, status, dropoff_lat, dropoff_lng, dropoff_grace_deadline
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

  -- Record actual arrival time only. Grace deadline was set at pickup via trigger
  -- and must NOT be overwritten here. Admin checks is_late from the timeline event.
  UPDATE deliveries
  SET    status              = 'en_route',
         arrived_dropoff_at  = NOW(),
         updated_at          = NOW()
  WHERE  id = p_delivery_id;

  INSERT INTO order_status_history (delivery_id, status, changed_by)
  VALUES (p_delivery_id, 'en_route', v_caller_id);

  PERFORM append_delivery_event(p_delivery_id, 'arrived_destination',
    json_build_object(
      'source',                 'rider_arrive_destination',
      'distance_m',             v_chk->'distance_m',
      -- is_late is Admin-only; the Rider never sees this
      'is_late',                CASE WHEN v_delivery.dropoff_grace_deadline IS NOT NULL
                                     THEN NOW() > v_delivery.dropoff_grace_deadline
                                     ELSE NULL END,
      'dropoff_grace_deadline', v_delivery.dropoff_grace_deadline
    )::jsonb);

  RETURN json_build_object('ok', true, 'reason', 'arrived',
    'distance_m', v_chk->'distance_m');
    -- Intentionally omit is_late from the client response — the 7-min grace is hidden.
END;
$$;

GRANT  EXECUTE ON FUNCTION rider_arrive_destination(UUID) TO authenticated;
REVOKE EXECUTE ON FUNCTION rider_arrive_destination(UUID) FROM anon;

COMMENT ON FUNCTION rider_arrive_pickup(UUID) IS
  'Records arrived_pickup_at. Grace deadline was set at acceptance by trg_set_pickup_eta '
  'and is NOT reset here. is_late = arrived_pickup_at > pickup_grace_deadline.';

COMMENT ON FUNCTION rider_arrive_destination(UUID) IS
  'Records arrived_dropoff_at. Grace deadline was set at pickup by trg_set_dropoff_eta. '
  'Rider is never shown is_late or the 7-minute grace window.';
