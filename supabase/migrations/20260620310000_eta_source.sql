-- =============================================================================
-- Migration: ETA source metadata (Group 9 / TA-009)
-- Version  : 20260620310000
-- Depends  : 20260620230000 (trg_set_pickup_eta, trg_set_dropoff_eta)
--
-- Confirmed defect:
--   The ETA triggers used haversine-derived estimates with no source metadata.
--   Haversine is a straight-line approximation — it cannot account for traffic,
--   road layout, or real routing. Using it silently as production road ETA risks
--   penalizing riders for conditions outside their control.
--
-- Fix:
--   1. Add pickup_eta_source and dropoff_eta_source columns to deliveries.
--   2. Update triggers to record the source ('haversine_fallback').
--   3. Add enforcement rule: haversine_fallback ETAs must NOT be used for
--      automatic financial penalties (late deductions) — Admin review required.
--   4. Admin dashboard can see eta_source to understand reliability of deadline.
-- =============================================================================

-- ── 1. Add ETA source columns ─────────────────────────────────────────────────
ALTER TABLE public.deliveries
  ADD COLUMN IF NOT EXISTS pickup_eta_source  TEXT DEFAULT 'unknown'
    CHECK (pickup_eta_source IN ('road_route', 'haversine_fallback', 'manual', 'unknown')),
  ADD COLUMN IF NOT EXISTS dropoff_eta_source TEXT DEFAULT 'unknown'
    CHECK (dropoff_eta_source IN ('road_route', 'haversine_fallback', 'manual', 'unknown'));

-- ── 2. Update pickup ETA trigger to record source ─────────────────────────────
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
  v_source       TEXT;
  AVG_SPEED_KMH  CONSTANT NUMERIC := 30;
  DEFAULT_SECS   CONSTANT NUMERIC := 1200; -- 20 min fallback
BEGIN
  IF NEW.status IS DISTINCT FROM 'driver_accepted' THEN RETURN NEW; END IF;
  IF OLD.status = 'driver_accepted' THEN RETURN NEW; END IF; -- idempotent

  IF NEW.pickup_lat IS NULL OR NEW.pickup_lng IS NULL OR NEW.driver_user_id IS NULL THEN
    v_travel_s := DEFAULT_SECS;
    v_source   := 'haversine_fallback';
  ELSE
    SELECT current_lat, current_lng
    INTO   v_rider_lat, v_rider_lng
    FROM   driver_profiles
    WHERE  user_id = NEW.driver_user_id;

    IF v_rider_lat IS NULL OR v_rider_lng IS NULL THEN
      v_travel_s := DEFAULT_SECS;
      v_source   := 'haversine_fallback';
    ELSE
      v_dist_km  := haversine_km(v_rider_lat, v_rider_lng, NEW.pickup_lat, NEW.pickup_lng);
      v_travel_s := GREATEST(180, (v_dist_km / AVG_SPEED_KMH) * 3600);
      v_source   := 'haversine_fallback';  -- will be upgraded to 'road_route' when routing service is integrated
    END IF;
  END IF;

  v_eta_at := NOW() + (v_travel_s || ' seconds')::interval;

  NEW.expected_pickup_at    := v_eta_at;
  NEW.pickup_grace_deadline := v_eta_at + INTERVAL '5 minutes';
  -- Record source so Admin knows this is an estimate, not a road-routed ETA.
  -- ENFORCEMENT RULE: haversine_fallback ETAs must not automatically deduct
  -- earnings — they require Admin review before any financial penalty is applied.
  NEW.pickup_eta_source     := v_source;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_set_pickup_eta ON public.deliveries;
CREATE TRIGGER trg_set_pickup_eta
  BEFORE UPDATE ON public.deliveries
  FOR EACH ROW
  WHEN (NEW.status = 'driver_accepted')
  EXECUTE FUNCTION trg_set_pickup_eta();

-- ── 3. Update dropoff ETA trigger to record source ────────────────────────────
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
  v_source      TEXT;
  AVG_SPEED_KMH CONSTANT NUMERIC := 30;
  DEFAULT_SECS  CONSTANT NUMERIC := 1500; -- 25 min fallback
BEGIN
  IF NEW.status IS DISTINCT FROM 'picked_up' THEN RETURN NEW; END IF;
  IF OLD.status = 'picked_up' THEN RETURN NEW; END IF;

  IF NEW.pickup_lat  IS NULL OR NEW.pickup_lng  IS NULL OR
     NEW.dropoff_lat IS NULL OR NEW.dropoff_lng IS NULL THEN
    v_travel_s := DEFAULT_SECS;
    v_source   := 'haversine_fallback';
  ELSE
    v_dist_km  := haversine_km(NEW.pickup_lat, NEW.pickup_lng, NEW.dropoff_lat, NEW.dropoff_lng);
    v_travel_s := GREATEST(180, (v_dist_km / AVG_SPEED_KMH) * 3600);
    v_source   := 'haversine_fallback';
  END IF;

  v_eta_at := NOW() + (v_travel_s || ' seconds')::interval;

  NEW.expected_dropoff_at    := v_eta_at;
  NEW.dropoff_grace_deadline := v_eta_at + INTERVAL '7 minutes';
  -- dropoff_eta_source is visible to Admin only (Rider never receives the 7-min grace window).
  NEW.dropoff_eta_source     := v_source;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_set_dropoff_eta ON public.deliveries;
CREATE TRIGGER trg_set_dropoff_eta
  BEFORE UPDATE ON public.deliveries
  FOR EACH ROW
  WHEN (NEW.status = 'picked_up')
  EXECUTE FUNCTION trg_set_dropoff_eta();

-- ── 4. is_late_enforecable — helper used by Admin dashboard ──────────────────
-- Returns true only if the ETA source is reliable enough to auto-flag lateness.
-- Currently: only 'road_route' source qualifies for enforcement.
-- 'haversine_fallback' requires Admin review.
CREATE OR REPLACE FUNCTION public.is_late_enforceable(p_eta_source TEXT)
RETURNS BOOLEAN
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT p_eta_source = 'road_route';
$$;

COMMENT ON FUNCTION public.is_late_enforceable(TEXT) IS
  'Returns true only for road_route ETA source. haversine_fallback ETAs must not '
  'trigger automatic financial penalties — Admin review is required first.';

-- =============================================================================
-- SQL test stubs (Docker unavailable — non-executable comments)
-- =============================================================================

-- TEST SUITE: ETA source
--
-- Test 1: trigger sets pickup_eta_source = 'haversine_fallback' on acceptance
--   UPDATE deliveries SET status='driver_accepted', driver_user_id=$R WHERE id=$D;
--   SELECT pickup_eta_source FROM deliveries WHERE id=$D; -- 'haversine_fallback'
--
-- Test 2: trigger sets dropoff_eta_source = 'haversine_fallback' on pickup
--   UPDATE deliveries SET status='picked_up' WHERE id=$D;
--   SELECT dropoff_eta_source FROM deliveries WHERE id=$D; -- 'haversine_fallback'
--
-- Test 3: is_late_enforceable('haversine_fallback') → false
--   SELECT is_late_enforceable('haversine_fallback'); -- false
--
-- Test 4: is_late_enforceable('road_route') → true
--   SELECT is_late_enforceable('road_route'); -- true
--
-- Test 5: dropoff_grace_deadline NOT returned to Rider in get_active_delivery_safe (pre-OTP)
--   SELECT get_active_delivery_safe(); -- must not include dropoff_grace_deadline
