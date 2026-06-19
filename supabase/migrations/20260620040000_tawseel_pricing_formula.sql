-- =============================================================================
-- Migration: Zone-based delivery pricing — geometry helpers + preview quote RPC
-- Version  : 20260620040000
-- Status   : MANUAL APPLY REQUIRED — do not auto-apply to production
-- Approved : 2026-06-20
-- =============================================================================
--
-- APPROVED ZONE ELIGIBILITY RULE (confirmed by product owner 2026-06-20):
--   • The PICKUP/STORE location MUST be inside an active delivery zone.
--   • The DROP-OFF/CUSTOMER location does NOT need to be inside that zone.
--   • The drop-off is valid as long as the trusted backend-calculated
--     distance from pickup to drop-off falls within a configured km range
--     for that pickup zone.
--   • Pickup outside all active zones → reject (pickup_outside_supported_zone).
--   • Pickup inside zone but distance outside all km ranges → reject
--     (distance_out_of_range or pricing_not_configured).
--
-- DISTANCE SOURCE (declared temporary fallback):
--   Server-side haversine (straight-line, not road distance).
--   Road-routing integration (OSRM / Google Routes API server-side) should
--   replace this when available. Client-side Google Maps route path is used
--   for display ONLY and must NEVER override the server financial distance.
--
-- RANGE BOUNDARY RULE (documented):
--   from_km ≤ distance_km < to_km
--   The final (highest to_km) range in a zone is inclusive on its upper bound.
--   Overlapping active ranges must not exist in the same zone.
--
-- PRICE FIELD MEANING (documented):
--   km_range.price = total store delivery amount (what the store pays, EGP)
--   platform_fee_amount = 5 EGP — constant, taken FROM the store price.
--   rider_earning_amount = store_price - platform_fee_amount.
--   The platform fee must NOT be added twice anywhere in the stack.
--
-- OVERLAP HANDLING (documented):
--   When multiple active zones match the pickup point:
--     • highest `priority` value wins.
--     • When two or more zones share the top priority → ambiguous_zone error.
--     • Admin should assign distinct priorities when zones overlap.
--
-- UNRESOLVED DECISIONS (manual Admin input required):
--   None after 2026-06-20 approval. Destination zone restriction removed.
-- =============================================================================

-- ─── 1. Extend delivery_zones ─────────────────────────────────────────────────

ALTER TABLE delivery_zones
  ADD COLUMN IF NOT EXISTS is_active      BOOLEAN   NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS priority       INTEGER   NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS currency       TEXT      NOT NULL DEFAULT 'EGP',
  ADD COLUMN IF NOT EXISTS google_place_id TEXT     NULL,
  ADD COLUMN IF NOT EXISTS created_by     UUID      NULL REFERENCES auth.users(id) ON DELETE SET NULL;

COMMENT ON COLUMN delivery_zones.is_active       IS 'Only active zones are matched for pricing.';
COMMENT ON COLUMN delivery_zones.priority        IS 'Higher value = selected first when multiple zones match a pickup point.';
COMMENT ON COLUMN delivery_zones.currency        IS 'ISO 4217 currency code for all prices in this zone (default EGP).';
COMMENT ON COLUMN delivery_zones.google_place_id IS 'Optional: Google place_id used during zone import (informational only).';
COMMENT ON COLUMN delivery_zones.created_by      IS 'Admin user who created the zone.';
COMMENT ON COLUMN delivery_zones.polygons        IS 'Array of polygon rings [[lat,lng],...]. Pickup point must be inside at least one ring. Drop-off need not be inside.';
COMMENT ON COLUMN delivery_zones.km_ranges       IS 'Array of {from, to, price} objects. price = total store delivery amount. Boundary: from <= d < to; last range inclusive on upper bound.';

-- ─── 2. point_in_polygon_jsonb — ray casting on one ring ─────────────────────

CREATE OR REPLACE FUNCTION point_in_polygon_jsonb(
  p_lat  NUMERIC,
  p_lng  NUMERIC,
  p_ring JSONB
)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE STRICT
SET search_path = public
AS $$
DECLARE
  n      INTEGER;
  i      INTEGER;
  j_idx  INTEGER;
  lat_i  NUMERIC; lng_i NUMERIC;
  lat_j  NUMERIC; lng_j NUMERIC;
  inside BOOLEAN := false;
BEGIN
  n := jsonb_array_length(p_ring);
  IF n < 3 THEN RETURN false; END IF;
  j_idx := n - 1;
  FOR i IN 0..(n - 1) LOOP
    lat_i := (p_ring -> i ->> 0)::NUMERIC;
    lng_i := (p_ring -> i ->> 1)::NUMERIC;
    lat_j := (p_ring -> j_idx ->> 0)::NUMERIC;
    lng_j := (p_ring -> j_idx ->> 1)::NUMERIC;
    IF ((lat_i > p_lat) <> (lat_j > p_lat))
       AND (p_lng < (lng_j - lng_i) * (p_lat - lat_i) / (lat_j - lat_i) + lng_i)
    THEN
      inside := NOT inside;
    END IF;
    j_idx := i;
  END LOOP;
  RETURN inside;
END;
$$;

REVOKE EXECUTE ON FUNCTION point_in_polygon_jsonb(NUMERIC, NUMERIC, JSONB)
  FROM PUBLIC, anon, authenticated;

-- ─── 3. point_in_zone_jsonb — any ring in the zone ───────────────────────────

CREATE OR REPLACE FUNCTION point_in_zone_jsonb(
  p_lat      NUMERIC,
  p_lng      NUMERIC,
  p_polygons JSONB
)
RETURNS BOOLEAN
LANGUAGE plpgsql
IMMUTABLE STRICT
SET search_path = public
AS $$
DECLARE
  i INTEGER;
BEGIN
  FOR i IN 0..(jsonb_array_length(p_polygons) - 1) LOOP
    IF point_in_polygon_jsonb(p_lat, p_lng, p_polygons -> i) THEN
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END;
$$;

REVOKE EXECUTE ON FUNCTION point_in_zone_jsonb(NUMERIC, NUMERIC, JSONB)
  FROM PUBLIC, anon, authenticated;

-- ─── 4. lookup_zone_price_from_jsonb — range matching ────────────────────────

CREATE OR REPLACE FUNCTION lookup_zone_price_from_jsonb(
  p_km_ranges   JSONB,
  p_distance_km NUMERIC
)
RETURNS NUMERIC
LANGUAGE plpgsql
IMMUTABLE STRICT
SET search_path = public
AS $$
DECLARE
  n          INTEGER;
  i          INTEGER;
  r          JSONB;
  r_from     NUMERIC;
  r_to       NUMERIC;
  best_to    NUMERIC := -1;
BEGIN
  n := jsonb_array_length(p_km_ranges);
  FOR i IN 0..(n - 1) LOOP
    r_to := (p_km_ranges -> i ->> 'to')::NUMERIC;
    IF r_to > best_to THEN best_to := r_to; END IF;
  END LOOP;

  FOR i IN 0..(n - 1) LOOP
    r      := p_km_ranges -> i;
    r_from := (r ->> 'from')::NUMERIC;
    r_to   := (r ->> 'to')::NUMERIC;
    IF p_distance_km >= r_from
       AND (p_distance_km < r_to OR (r_to = best_to AND p_distance_km = r_to))
    THEN
      RETURN (r ->> 'price')::NUMERIC;
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION lookup_zone_price_from_jsonb(JSONB, NUMERIC)
  FROM PUBLIC, anon, authenticated;

-- ─── 5. Internal zone resolver — returns zone or error code ──────────────────
-- Used by both get_delivery_quote (preview) and create_delivery_quote (storing).
-- Returns (zone_id, zone_name, km_ranges, currency, error_code).
-- error_code is NULL when a unique zone was found.

CREATE OR REPLACE FUNCTION _resolve_pickup_zone(
  p_lat NUMERIC,
  p_lng NUMERIC,
  OUT zone_id      UUID,
  OUT zone_name    TEXT,
  OUT km_ranges    JSONB,
  OUT currency     TEXT,
  OUT error_code   TEXT
)
RETURNS RECORD
LANGUAGE plpgsql
STABLE STRICT
SET search_path = public
AS $$
DECLARE
  v_top_priority INTEGER;
  v_top_count    INTEGER;
BEGIN
  -- Check if any active zone contains the pickup point
  IF NOT EXISTS (
    SELECT 1 FROM delivery_zones
    WHERE is_active = true
      AND point_in_zone_jsonb(p_lat, p_lng, polygons)
  ) THEN
    error_code := 'pickup_outside_supported_zone';
    RETURN;
  END IF;

  -- Find highest priority among matching zones
  SELECT MAX(dz.priority) INTO v_top_priority
  FROM delivery_zones dz
  WHERE dz.is_active = true
    AND point_in_zone_jsonb(p_lat, p_lng, dz.polygons);

  -- Count zones at that top priority
  SELECT COUNT(*) INTO v_top_count
  FROM delivery_zones dz
  WHERE dz.is_active = true
    AND dz.priority = v_top_priority
    AND point_in_zone_jsonb(p_lat, p_lng, dz.polygons);

  IF v_top_count > 1 THEN
    error_code := 'ambiguous_zone';
    RETURN;
  END IF;

  -- Unique highest-priority zone
  SELECT dz.id, dz.name, dz.km_ranges, dz.currency
  INTO   zone_id, zone_name, km_ranges, currency
  FROM   delivery_zones dz
  WHERE  dz.is_active = true
    AND  dz.priority = v_top_priority
    AND  point_in_zone_jsonb(p_lat, p_lng, dz.polygons);

  error_code := NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION _resolve_pickup_zone(NUMERIC, NUMERIC)
  FROM PUBLIC, anon, authenticated;

-- ─── 6. get_delivery_quote — preview (does NOT store) ────────────────────────
-- Use this to show the user price before confirming.
-- Call create_delivery_quote (migration 90000) at submit time.

CREATE OR REPLACE FUNCTION get_delivery_quote(
  p_pickup_lat NUMERIC,
  p_pickup_lng NUMERIC,
  p_dest_lat   NUMERIC,
  p_dest_lng   NUMERIC
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_zone          RECORD;
  v_km            NUMERIC;
  v_price         NUMERIC;
  v_platform_fee  NUMERIC := 5;
  v_range_from    NUMERIC;
  v_range_to      NUMERIC;
  n INTEGER; i INTEGER; r JSONB; r_from NUMERIC; r_to NUMERIC; best_to NUMERIC := -1;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN json_build_object('ok', false, 'error_code', 'not_authenticated');
  END IF;

  IF p_pickup_lat NOT BETWEEN -90  AND 90
  OR p_pickup_lng NOT BETWEEN -180 AND 180
  OR p_dest_lat   NOT BETWEEN -90  AND 90
  OR p_dest_lng   NOT BETWEEN -180 AND 180 THEN
    RETURN json_build_object('ok', false, 'error_code', 'invalid_coordinates');
  END IF;

  v_zone := _resolve_pickup_zone(p_pickup_lat, p_pickup_lng);
  IF v_zone.error_code IS NOT NULL THEN
    RETURN json_build_object('ok', false, 'error_code', v_zone.error_code,
      'error_ar', CASE v_zone.error_code
        WHEN 'pickup_outside_supported_zone' THEN 'موقع الاستلام خارج مناطق التوصيل'
        WHEN 'ambiguous_zone'                THEN 'تداخل في مناطق التوصيل — يرجى التواصل مع الدعم'
        ELSE v_zone.error_code
      END);
  END IF;

  v_km := haversine_km(p_pickup_lat::double precision, p_pickup_lng::double precision,
                       p_dest_lat::double precision,   p_dest_lng::double precision);

  -- Find matching range
  n := jsonb_array_length(v_zone.km_ranges);
  FOR i IN 0..(n - 1) LOOP
    r_to := (v_zone.km_ranges -> i ->> 'to')::NUMERIC;
    IF r_to > best_to THEN best_to := r_to; END IF;
  END LOOP;
  FOR i IN 0..(n - 1) LOOP
    r      := v_zone.km_ranges -> i;
    r_from := (r ->> 'from')::NUMERIC;
    r_to   := (r ->> 'to')::NUMERIC;
    IF v_km >= r_from AND (v_km < r_to OR (r_to = best_to AND v_km = r_to)) THEN
      v_price      := (r ->> 'price')::NUMERIC;
      v_range_from := r_from;
      v_range_to   := r_to;
      EXIT;
    END IF;
  END LOOP;

  IF v_price IS NULL THEN
    RETURN json_build_object(
      'ok', false, 'error_code', 'distance_out_of_range',
      'zone_id',    v_zone.zone_id,   'zone_name', v_zone.zone_name,
      'distance_km', ROUND(v_km::NUMERIC, 2),
      'error_ar', 'المسافة خارج نطاق التسعير المحدد لهذه المنطقة'
    );
  END IF;

  RETURN json_build_object(
    'ok',                  true,
    'zone_id',             v_zone.zone_id,
    'zone_name',           v_zone.zone_name,
    'distance_km',         ROUND(v_km::NUMERIC, 2),
    'store_total_amount',  v_price,
    'platform_fee_amount', v_platform_fee,
    'rider_earning_amount', v_price - v_platform_fee,
    'currency',            COALESCE(v_zone.currency, 'EGP'),
    'range_from_km',       v_range_from,
    'range_to_km',         v_range_to,
    'distance_source',     'haversine_straight_line'
  );
END;
$$;

GRANT  EXECUTE ON FUNCTION get_delivery_quote(NUMERIC, NUMERIC, NUMERIC, NUMERIC) TO authenticated;
REVOKE EXECUTE ON FUNCTION get_delivery_quote(NUMERIC, NUMERIC, NUMERIC, NUMERIC) FROM anon;

COMMENT ON FUNCTION get_delivery_quote(NUMERIC, NUMERIC, NUMERIC, NUMERIC) IS
  'Preview quote — does not store. Zone matched by pickup point; drop-off may be outside zone. '
  'Call create_delivery_quote at submit time for a stored, binding quote.';

-- ─── 7. Update calculate_delivery_pricing_on_insert (zone-based, pre-quote) ──
-- This version handles the case where quote_id is not yet used (migration 90000
-- adds quote-aware version). Kept here so the trigger works before 90000 is applied.

CREATE OR REPLACE FUNCTION calculate_delivery_pricing_on_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_zone  RECORD;
  v_km    NUMERIC;
  v_price NUMERIC;
BEGIN
  IF NEW.pickup_lat IS NULL OR NEW.pickup_lng IS NULL
     OR NEW.dropoff_lat IS NULL OR NEW.dropoff_lng IS NULL THEN
    RAISE EXCEPTION 'pickup_lat, pickup_lng, dropoff_lat, dropoff_lng are required';
  END IF;

  v_zone := _resolve_pickup_zone(NEW.pickup_lat::NUMERIC, NEW.pickup_lng::NUMERIC);
  IF v_zone.error_code IS NOT NULL THEN
    RAISE EXCEPTION 'Delivery rejected: % — configure zones via Admin dashboard', v_zone.error_code;
  END IF;

  v_km    := haversine_km(NEW.pickup_lat, NEW.pickup_lng, NEW.dropoff_lat, NEW.dropoff_lng);
  v_price := lookup_zone_price_from_jsonb(v_zone.km_ranges, v_km::NUMERIC);

  IF v_price IS NULL THEN
    RAISE EXCEPTION
      'Distance %.2f km is not covered by any active pricing range in zone "%s". Configure ranges via Admin.',
      v_km, v_zone.zone_name;
  END IF;

  NEW.payout_amount    := v_price;
  NEW.commission_amount := NULL;
  RETURN NEW;
END;
$$;

-- ─── 8. Deprecate global lookup_delivery_price ────────────────────────────────

CREATE OR REPLACE FUNCTION lookup_delivery_price(p_km NUMERIC)
RETURNS NUMERIC
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RAISE EXCEPTION
    'lookup_delivery_price is deprecated. Zone-based pricing is now handled by '
    'lookup_zone_price_from_jsonb() + _resolve_pickup_zone(). '
    'Configure pricing via delivery_zones.km_ranges in the Admin dashboard.';
END;
$$;

REVOKE EXECUTE ON FUNCTION lookup_delivery_price(NUMERIC) FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION lookup_delivery_price(NUMERIC) IS 'DEPRECATED — raises exception. Use zone-based RPCs.';

-- ─── 9. delivery_quotes table ─────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS delivery_quotes (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  store_user_id        UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  zone_id              UUID        NOT NULL REFERENCES delivery_zones(id) ON DELETE RESTRICT,
  zone_name            TEXT        NOT NULL,
  range_from_km        NUMERIC     NOT NULL,
  range_to_km          NUMERIC     NOT NULL,
  pickup_lat           NUMERIC     NOT NULL,
  pickup_lng           NUMERIC     NOT NULL,
  dest_lat             NUMERIC     NOT NULL,
  dest_lng             NUMERIC     NOT NULL,
  distance_km          NUMERIC     NOT NULL,
  distance_source      TEXT        NOT NULL DEFAULT 'haversine_straight_line',
  store_total_amount   NUMERIC     NOT NULL CHECK (store_total_amount > 0),
  platform_fee_amount  NUMERIC     NOT NULL CHECK (platform_fee_amount >= 0),
  rider_earning_amount NUMERIC     NOT NULL CHECK (rider_earning_amount >= 0),
  currency             TEXT        NOT NULL DEFAULT 'EGP',
  pricing_version      TEXT        NOT NULL,  -- md5 of km_ranges at quote time
  expires_at           TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '10 minutes',
  used_at              TIMESTAMPTZ NULL,
  delivery_id          UUID        NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE delivery_quotes ENABLE ROW LEVEL SECURITY;

CREATE POLICY "store_see_own_quotes" ON delivery_quotes
  FOR SELECT USING (store_user_id = auth.uid());

COMMENT ON TABLE delivery_quotes IS
  'Short-lived (10 min) trusted price quotes. Zone and distance locked at creation. '
  'Delivery creation must consume a valid unexpired quote via the trigger in migration 90000.';
COMMENT ON COLUMN delivery_quotes.pricing_version    IS 'md5(km_ranges::TEXT) at quote creation time — proves which Admin pricing was in effect.';
COMMENT ON COLUMN delivery_quotes.store_total_amount IS 'Total store delivery price (EGP) — snapshot, immutable after creation.';
COMMENT ON COLUMN delivery_quotes.platform_fee_amount IS '5 EGP platform fee, taken from store_total_amount. Do not add again.';
COMMENT ON COLUMN delivery_quotes.rider_earning_amount IS 'store_total_amount - platform_fee_amount. Pre-commission rider earning.';

-- ─── 10. delivery_pricing table — mark LEGACY ─────────────────────────────────

COMMENT ON TABLE delivery_pricing IS
  'LEGACY: Global pricing tiers, superseded by delivery_zones.km_ranges. '
  'Admin Prices tab still uses this. Do not use for server-side pricing decisions.';

-- ─── 11. RLS: authenticated can read active zones (for zone name display) ─────

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'delivery_zones'
      AND policyname = 'authenticated_read_zones'
  ) THEN
    CREATE POLICY "authenticated_read_zones" ON delivery_zones FOR SELECT USING (true);
  END IF;
END;
$$;
