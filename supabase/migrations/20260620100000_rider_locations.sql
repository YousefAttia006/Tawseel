-- =============================================================================
-- Migration: rider_locations table
-- Version  : 20260620100000
-- Status   : MANUAL APPLY REQUIRED — must apply BEFORE 20260620050000 if
--            validate_pickup_location / validate_destination_location are used.
-- =============================================================================
--
-- Stores periodic server-side Rider GPS readings.
-- Geofence RPCs (migration 50000) read from this table instead of trusting
-- client-supplied coordinates in transition requests.
--
-- The mobile client calls record_rider_location() via RPC to push location.
-- The server timestamps the insert — client timestamps are not stored.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.rider_locations (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_user_id  UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  delivery_id    UUID        NULL        REFERENCES public.deliveries(id) ON DELETE SET NULL,
  lat            DOUBLE PRECISION NOT NULL CHECK (lat BETWEEN -90  AND 90),
  lng            DOUBLE PRECISION NOT NULL CHECK (lng BETWEEN -180 AND 180),
  accuracy_m     NUMERIC     NULL CHECK (accuracy_m >= 0),
  recorded_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()   -- server timestamp, not client
);

CREATE INDEX IF NOT EXISTS idx_rider_locations_rider_recent
  ON public.rider_locations (rider_user_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_rider_locations_delivery
  ON public.rider_locations (delivery_id)
  WHERE delivery_id IS NOT NULL;

-- Keep only last 500 rows per Rider (old rows pruned by trigger)
CREATE OR REPLACE FUNCTION _prune_old_rider_locations()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  DELETE FROM public.rider_locations
  WHERE id IN (
    SELECT id
    FROM   public.rider_locations
    WHERE  rider_user_id = NEW.rider_user_id
    ORDER  BY recorded_at DESC
    OFFSET 500
  );
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_prune_rider_locations ON public.rider_locations;
CREATE TRIGGER trg_prune_rider_locations
  AFTER INSERT ON public.rider_locations
  FOR EACH ROW EXECUTE FUNCTION _prune_old_rider_locations();

ALTER TABLE public.rider_locations ENABLE ROW LEVEL SECURITY;

-- Rider can insert own location
CREATE POLICY "rider_insert_own_location" ON public.rider_locations
  FOR INSERT WITH CHECK (rider_user_id = auth.uid());

-- Rider can read own location
CREATE POLICY "rider_read_own_location" ON public.rider_locations
  FOR SELECT USING (rider_user_id = auth.uid());

-- Admin can read all locations
CREATE POLICY "admin_read_rider_locations" ON public.rider_locations
  FOR SELECT USING (
    EXISTS (SELECT 1 FROM user_roles WHERE user_id = auth.uid() AND role = 'admin')
  );

-- =============================================================================
-- record_rider_location RPC — authenticated Rider pushes a GPS fix
-- Server supplies the timestamp — client timestamp is not used.
-- =============================================================================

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
  v_caller_id UUID := auth.uid();
BEGIN
  IF v_caller_id IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'not_authenticated');
  END IF;

  IF p_lat NOT BETWEEN -90 AND 90 OR p_lng NOT BETWEEN -180 AND 180 THEN
    RETURN json_build_object('ok', false, 'error', 'invalid_coordinates');
  END IF;

  -- Verify caller is a driver (prevents Store/Admin misuse)
  IF NOT EXISTS (SELECT 1 FROM driver_profiles WHERE user_id = v_caller_id) THEN
    RETURN json_build_object('ok', false, 'error', 'not_a_rider');
  END IF;

  INSERT INTO public.rider_locations (rider_user_id, delivery_id, lat, lng, accuracy_m)
  VALUES (v_caller_id, p_delivery_id, p_lat, p_lng, p_accuracy_m);

  RETURN json_build_object('ok', true);
END;
$$;

GRANT  EXECUTE ON FUNCTION record_rider_location(DOUBLE PRECISION, DOUBLE PRECISION, NUMERIC, UUID) TO authenticated;
REVOKE EXECUTE ON FUNCTION record_rider_location(DOUBLE PRECISION, DOUBLE PRECISION, NUMERIC, UUID) FROM anon;

COMMENT ON TABLE public.rider_locations IS
  'Server-timestamped GPS fixes from Rider devices. '
  'Used by geofence RPCs to validate proximity without trusting client-supplied coordinates.';

COMMENT ON FUNCTION record_rider_location(DOUBLE PRECISION, DOUBLE PRECISION, NUMERIC, UUID) IS
  'Rider pushes a GPS fix. Server supplies recorded_at timestamp. '
  'Client timestamp is not stored. Oldest rows beyond 500 are pruned automatically.';
