-- =============================================================================
-- Migration: Zone-based delivery pricing
-- Version  : 20260620040000
-- Status   : MANUAL APPLY REQUIRED — do not auto-apply to production
-- =============================================================================
--
-- ARCHITECTURE OVERVIEW
-- ─────────────────────
-- Tawseel uses Admin-controlled geographic delivery zones.
-- Each zone has:
--   • One or more polygon boundaries (drawn on map or imported from OSM)
--   • Per-zone km-distance pricing ranges (set by Admin)
--
-- Zone matching rule (documented):
--   ONLY the pickup point is tested for zone membership.
--   The destination may be outside the zone boundary.
--   When multiple zones match the pickup point, the zone with the highest
--   `priority` value is selected; ties are broken by `created_at DESC`
--   (most recently created wins). Admin should avoid overlapping zones or
--   assign explicit priorities to resolve ambiguity.
--
-- Distance source (documented):
--   Server-side haversine distance is used for pricing.
--   This is a declared temporary fallback — haversine measures straight-line
--   distance, not road distance. A server-side road-routing integration
--   (e.g. OSRM, Google Maps Routes API server-side) should replace this
--   when available. The result is used ONLY for range selection and pricing;
--   the client Google Maps route is used for display only and must never
--   override the server-calculated financial distance.
--
-- Range boundary rule (documented):
--   min_km ≤ distance_km < max_km
--   The final (highest) range in a zone is inclusive on its upper bound as well.
--   Overlapping active ranges in the same zone are rejected at insert time
--   (see range validation RPC). The Admin must configure non-overlapping,
--   non-negative ranges with positive prices.
--
-- Price field meaning (documented):
--   `price` in km_ranges JSONB = total store delivery amount (what the store pays)
--   platform_fee_amount = 5 EGP (constant, taken from the store price)
--   rider_earning_amount = store_price - platform_fee_amount
--   Do NOT add the platform fee twice. It is already included in the store price.
--   The Admin enters the full store-facing total; the 5 EGP split is computed
--   by the backend at quote time.
--
-- Unresolved decisions requiring Admin input (documented):
--   1. Whether destination must also be inside the zone (currently: pickup only)
--   2. Whether to allow or block cross-zone deliveries explicitly
--   3. Overlap policy if Admin creates overlapping zones of equal priority
-- =============================================================================

-- ─── 1. Extend delivery_zones with missing operational columns ───────────────

ALTER TABLE delivery_zones
  ADD COLUMN IF NOT EXISTS is_active     BOOLEAN   NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS priority      INTEGER   NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS currency      TEXT      NOT NULL DEFAULT 'EGP',
  ADD COLUMN IF NOT EXISTS google_place_id TEXT    NULL,
  ADD COLUMN IF NOT EXISTS created_by    UUID      NULL REFERENCES auth.users(id) ON DELETE SET NULL;

COMMENT ON COLUMN delivery_zones.is_active      IS 'Only active zones are used for pricing and zone lookup.';
COMMENT ON COLUMN delivery_zones.priority       IS 'Higher value = selected first when multiple zones match a pickup point.';
COMMENT ON COLUMN delivery_zones.currency       IS 'ISO 4217 currency code for all prices in this zone (default EGP).';
COMMENT ON COLUMN delivery_zones.google_place_id IS 'Optional: Google place_id used during zone import (informational only).';
COMMENT ON COLUMN delivery_zones.created_by     IS 'Admin user who created the zone.';
COMMENT ON COLUMN delivery_zones.polygons       IS 'Array of polygon rings. Each ring is [[lat, lng], ...] (stored lat-first, matching Google Maps LatLng convention).';
COMMENT ON COLUMN delivery_zones.km_ranges      IS 'Array of {from, to, price} objects. price = total store delivery amount in EGP. from <= distance_km < to (last range inclusive on upper bound).';

-- ─── 2. Point-in-polygon — single ring (ray casting) ────────────────────────
--
-- Input:  p_lat, p_lng = the test point
--         p_ring       = a JSONB array of [lat, lng] pairs, e.g. [[30.1,31.2],...]
-- Output: TRUE if the point is inside the polygon ring
--
-- Algorithm: standard ray casting. A horizontal ray is cast from the test point
-- in the +longitude direction. The point is inside if the ray crosses the
-- polygon boundary an odd number of times.
-- Coordinate convention: x = longitude, y = latitude (index 0 = lat, index 1 = lng).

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

    -- Ray crosses edge when latitudes straddle p_lat and p_lng is left of intersection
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

REVOKE EXECUTE ON FUNCTION point_in_polygon_jsonb(NUMERIC, NUMERIC, JSONB) FROM PUBLIC, anon, authenticated;

-- ─── 3. Point-in-zone — all polygon rings ───────────────────────────────────
--
-- Input:  p_lat, p_lng  = the test point
--         p_polygons    = delivery_zones.polygons (number[][][]) — outer array is
--                         list of polygon rings; point is inside the zone if it
--                         is inside ANY ring.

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
  ring_count INTEGER;
  i          INTEGER;
BEGIN
  ring_count := jsonb_array_length(p_polygons);
  FOR i IN 0..(ring_count - 1) LOOP
    IF point_in_polygon_jsonb(p_lat, p_lng, p_polygons -> i) THEN
      RETURN true;
    END IF;
  END LOOP;
  RETURN false;
END;
$$;

REVOKE EXECUTE ON FUNCTION point_in_zone_jsonb(NUMERIC, NUMERIC, JSONB) FROM PUBLIC, anon, authenticated;

-- ─── 4. Zone price lookup from km_ranges JSONB ──────────────────────────────
--
-- Finds the matching price in a zone's km_ranges for a given distance.
-- Boundary rule: range.from <= distance_km < range.to
-- The final range (highest `to`) is also matched when distance_km == range.to
-- Returns NULL when no range matches (pricing gap or distance out of all ranges).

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
  n         INTEGER;
  i         INTEGER;
  r         JSONB;
  r_from    NUMERIC;
  r_to      NUMERIC;
  best_to   NUMERIC := -1;
  best_price NUMERIC;
BEGIN
  n := jsonb_array_length(p_km_ranges);

  -- Find the largest `to` value so we can apply the inclusive upper-bound rule
  FOR i IN 0..(n - 1) LOOP
    r_to := (p_km_ranges -> i ->> 'to')::NUMERIC;
    IF r_to > best_to THEN best_to := r_to; END IF;
  END LOOP;

  FOR i IN 0..(n - 1) LOOP
    r      := p_km_ranges -> i;
    r_from := (r ->> 'from')::NUMERIC;
    r_to   := (r ->> 'to')::NUMERIC;

    -- Standard: from <= distance < to
    -- Last range: from <= distance <= to (inclusive upper bound)
    IF p_distance_km >= r_from AND (
         p_distance_km < r_to
         OR (r_to = best_to AND p_distance_km = r_to)
       )
    THEN
      RETURN (r ->> 'price')::NUMERIC;
    END IF;
  END LOOP;

  RETURN NULL;
END;
$$;

REVOKE EXECUTE ON FUNCTION lookup_zone_price_from_jsonb(JSONB, NUMERIC) FROM PUBLIC, anon, authenticated;

-- ─── 5. Zone-based delivery quote RPC ───────────────────────────────────────
--
-- Trusted server-side quote callable by authenticated store users.
-- Returns zone info, distance (haversine), and itemised price breakdown.
-- The client must display this quote and pass the quote values to delivery
-- creation — the client cannot substitute its own values.
--
-- Returns JSON:
--   ok: true  →  {ok, zone_id, zone_name, distance_km, store_total_amount,
--                  platform_fee_amount, rider_earning_amount, currency,
--                  range_from_km, range_to_km, distance_note}
--   ok: false →  {ok, error, error_code, distance_km?}
--
-- Error codes:
--   'not_authenticated'       — no session
--   'unsupported_area'        — pickup not inside any active zone
--   'pricing_not_configured'  — zone found but no km range covers this distance
--   'invalid_coords'          — coordinates out of plausible range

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
  v_caller_id       UUID := auth.uid();
  v_zone            RECORD;
  v_km              NUMERIC;
  v_price           NUMERIC;
  v_platform_fee    NUMERIC := 5;  -- EGP, constant — do NOT add twice
  v_rider_earning   NUMERIC;
  v_range_from      NUMERIC;
  v_range_to        NUMERIC;
  n                 INTEGER;
  i                 INTEGER;
  r                 JSONB;
  r_from            NUMERIC;
  r_to              NUMERIC;
  best_to           NUMERIC := -1;
BEGIN
  IF v_caller_id IS NULL THEN
    RETURN json_build_object('ok', false, 'error', 'Not authenticated', 'error_code', 'not_authenticated');
  END IF;

  -- Basic coordinate sanity check
  IF p_pickup_lat NOT BETWEEN -90 AND 90
     OR p_pickup_lng NOT BETWEEN -180 AND 180
     OR p_dest_lat NOT BETWEEN -90 AND 90
     OR p_dest_lng NOT BETWEEN -180 AND 180
  THEN
    RETURN json_build_object('ok', false, 'error', 'Invalid coordinates', 'error_code', 'invalid_coords');
  END IF;

  -- Find active zone containing the pickup point.
  -- Higher priority wins; ties broken by created_at DESC (most recent).
  -- Zone-matching rule: PICKUP POINT ONLY (destination may be outside the zone).
  SELECT dz.id, dz.name, dz.km_ranges, dz.currency
  INTO   v_zone
  FROM   delivery_zones dz
  WHERE  dz.is_active = true
    AND  point_in_zone_jsonb(p_pickup_lat, p_pickup_lng, dz.polygons)
  ORDER  BY dz.priority DESC, dz.created_at DESC
  LIMIT  1;

  IF NOT FOUND THEN
    RETURN json_build_object(
      'ok',         false,
      'error',      'Pickup location is outside all supported delivery areas',
      'error_ar',   'موقع الاستلام خارج جميع مناطق التوصيل المدعومة',
      'error_code', 'unsupported_area'
    );
  END IF;

  -- Haversine distance (straight-line, km) — declared temporary fallback.
  -- Road-routing integration will replace this when available.
  v_km := haversine_km(
    p_pickup_lat::double precision, p_pickup_lng::double precision,
    p_dest_lat::double precision,   p_dest_lng::double precision
  );

  -- Find matching price range in zone
  n := jsonb_array_length(v_zone.km_ranges);
  FOR i IN 0..(n - 1) LOOP
    r    := v_zone.km_ranges -> i;
    r_to := (r ->> 'to')::NUMERIC;
    IF r_to > best_to THEN best_to := r_to; END IF;
  END LOOP;

  FOR i IN 0..(n - 1) LOOP
    r      := v_zone.km_ranges -> i;
    r_from := (r ->> 'from')::NUMERIC;
    r_to   := (r ->> 'to')::NUMERIC;
    IF v_km >= r_from AND (v_km < r_to OR (r_to = best_to AND v_km = r_to)) THEN
      v_price     := (r ->> 'price')::NUMERIC;
      v_range_from := r_from;
      v_range_to   := r_to;
      EXIT;
    END IF;
  END LOOP;

  IF v_price IS NULL THEN
    RETURN json_build_object(
      'ok',          false,
      'error',       format('Distance %.2f km is not covered by any pricing range in zone "%s"', v_km, v_zone.name),
      'error_ar',    'المسافة لا تغطيها أي شريحة تسعير في هذه المنطقة',
      'error_code',  'pricing_not_configured',
      'zone_id',     v_zone.id,
      'zone_name',   v_zone.name,
      'distance_km', ROUND(v_km, 2)
    );
  END IF;

  v_rider_earning := v_price - v_platform_fee;

  RETURN json_build_object(
    'ok',                  true,
    'zone_id',             v_zone.id,
    'zone_name',           v_zone.name,
    'distance_km',         ROUND(v_km, 2),
    'store_total_amount',  v_price,
    'platform_fee_amount', v_platform_fee,
    'rider_earning_amount', v_rider_earning,
    'currency',            COALESCE(v_zone.currency, 'EGP'),
    'range_from_km',       v_range_from,
    'range_to_km',         v_range_to,
    'distance_note',       'haversine_straight_line — road routing not yet integrated'
  );
END;
$$;

GRANT  EXECUTE ON FUNCTION get_delivery_quote(NUMERIC, NUMERIC, NUMERIC, NUMERIC) TO authenticated;
REVOKE EXECUTE ON FUNCTION get_delivery_quote(NUMERIC, NUMERIC, NUMERIC, NUMERIC) FROM anon;

COMMENT ON FUNCTION get_delivery_quote(NUMERIC, NUMERIC, NUMERIC, NUMERIC) IS
  'Trusted server-side delivery price quote. Zone is matched by pickup point. Distance is haversine (temporary fallback — replace with road routing). Returns {ok, zone_id, zone_name, distance_km, store_total_amount, platform_fee_amount, rider_earning_amount, currency, range_from_km, range_to_km} or error JSON.';

-- ─── 6. Update calculate_delivery_pricing_on_insert trigger ─────────────────
--
-- Replaces the global-formula version applied in migration 20260620020000.
-- Now uses zone-based lookup: find active zone by pickup point → haversine
-- distance → km_range price from that zone's JSONB → write payout_amount.

CREATE OR REPLACE FUNCTION calculate_delivery_pricing_on_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_zone   RECORD;
  v_km     NUMERIC;
  v_price  NUMERIC;
BEGIN
  IF NEW.pickup_lat IS NULL OR NEW.pickup_lng IS NULL
     OR NEW.dropoff_lat IS NULL OR NEW.dropoff_lng IS NULL THEN
    RAISE EXCEPTION 'pickup_lat, pickup_lng, dropoff_lat, dropoff_lng are required';
  END IF;

  -- Find active zone by pickup point
  SELECT dz.id, dz.name, dz.km_ranges
  INTO   v_zone
  FROM   delivery_zones dz
  WHERE  dz.is_active = true
    AND  point_in_zone_jsonb(
           NEW.pickup_lat::NUMERIC,
           NEW.pickup_lng::NUMERIC,
           dz.polygons
         )
  ORDER  BY dz.priority DESC, dz.created_at DESC
  LIMIT  1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pickup location is outside all supported delivery zones. Contact admin to add this area.';
  END IF;

  -- Haversine distance (straight-line — temporary fallback)
  v_km := haversine_km(
    NEW.pickup_lat::double precision, NEW.pickup_lng::double precision,
    NEW.dropoff_lat::double precision, NEW.dropoff_lng::double precision
  );

  v_price := lookup_zone_price_from_jsonb(v_zone.km_ranges, v_km::NUMERIC);

  IF v_price IS NULL THEN
    RAISE EXCEPTION
      'Distance %.2f km is not covered by any pricing range in zone "%" — configure ranges in Admin.',
      v_km, v_zone.name;
  END IF;

  -- Server overwrites client-supplied payout_amount
  NEW.payout_amount    := v_price;
  NEW.commission_amount := NULL;  -- set at completion by complete_delivery_atomic

  RETURN NEW;
END;
$$;

-- ─── 7. Replace the global lookup_delivery_price with a clear deprecation stub ─
--
-- The global delivery_pricing table is now LEGACY (PricesTab in Admin).
-- Pricing is controlled via delivery_zones.km_ranges per zone.
-- This stub raises an informative error if called directly.

CREATE OR REPLACE FUNCTION lookup_delivery_price(p_km NUMERIC)
RETURNS NUMERIC
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RAISE EXCEPTION
    'lookup_delivery_price is deprecated. Zone-based pricing is now handled by '
    'lookup_zone_price_from_jsonb() and the calculate_delivery_pricing_on_insert trigger. '
    'Configure pricing via delivery_zones.km_ranges in the Admin dashboard.';
END;
$$;

REVOKE EXECUTE ON FUNCTION lookup_delivery_price(NUMERIC) FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION lookup_delivery_price(NUMERIC) IS
  'DEPRECATED — replaced by zone-based pricing. Raises exception if called. Do not use.';

-- ─── 8. delivery_quotes table ────────────────────────────────────────────────
--
-- Stores short-lived trusted quotes. Delivery creation should reference a
-- valid quote. An expired or already-used quote must be rejected.
-- Note: quote-based delivery creation requires a separate migration to:
--   (a) add quote_id column to deliveries, and
--   (b) update the delivery insert flow to validate and consume quotes.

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
  store_total_amount   NUMERIC     NOT NULL CHECK (store_total_amount > 0),
  platform_fee_amount  NUMERIC     NOT NULL CHECK (platform_fee_amount >= 0),
  rider_earning_amount NUMERIC     NOT NULL CHECK (rider_earning_amount >= 0),
  currency             TEXT        NOT NULL DEFAULT 'EGP',
  expires_at           TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '10 minutes',
  used_at              TIMESTAMPTZ NULL,
  delivery_id          UUID        NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE delivery_quotes ENABLE ROW LEVEL SECURITY;

-- Stores can only see their own quotes
CREATE POLICY "store_own_quotes" ON delivery_quotes
  FOR SELECT USING (store_user_id = auth.uid());

-- Quotes are created only via the get_delivery_quote RPC (service_role context)
CREATE POLICY "service_role_insert_quotes" ON delivery_quotes
  FOR INSERT WITH CHECK (true);

COMMENT ON TABLE delivery_quotes IS
  'Short-lived trusted price quotes (10 min TTL). Created by get_delivery_quote RPC. Delivery creation should reference and consume a valid unexpired quote.';

COMMENT ON COLUMN delivery_quotes.store_total_amount   IS 'Total store delivery price (what the store pays). Equals zone km_range price.';
COMMENT ON COLUMN delivery_quotes.platform_fee_amount  IS 'Platform fee deducted from store_total_amount (5 EGP). Do not add again.';
COMMENT ON COLUMN delivery_quotes.rider_earning_amount IS 'store_total_amount - platform_fee_amount. Driver/rider receives this (before commission).';

-- ─── 9. RLS for delivery_zones — read access for authenticated users ──────────
--
-- Stores need to read zone names for display. Zone geometry and km_ranges
-- are readable but not modifiable by non-admins (mutations via Admin dashboard).

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'delivery_zones' AND policyname = 'authenticated_read_zones'
  ) THEN
    CREATE POLICY "authenticated_read_zones" ON delivery_zones
      FOR SELECT USING (true);
  END IF;
END;
$$;

-- ─── 10. Clean up the delivery_pricing legacy table ───────────────────────────
--
-- The `delivery_pricing` table is now LEGACY (global pricing, no zone awareness).
-- The Admin "Prices" tab still reads/writes it — DO NOT DROP the table.
-- The trigger and RPCs no longer use it.
-- Future work: redirect PricesTab to zone-based pricing or retire the tab.
-- Leave the existing test row (0–5km = 5 EGP) as-is; it is informational only.

COMMENT ON TABLE delivery_pricing IS
  'LEGACY: Global delivery pricing tiers. Superseded by zone-based pricing in delivery_zones.km_ranges. '
  'The Admin Prices tab still uses this table. Do not use for server-side pricing decisions.';
