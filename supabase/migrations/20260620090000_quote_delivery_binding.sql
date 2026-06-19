-- =============================================================================
-- Migration: Quote-to-delivery binding and create_delivery_quote RPC
-- Version  : 20260620090000
-- Status   : MANUAL APPLY REQUIRED — apply AFTER 20260620040000
-- Depends  : 20260620040000 (delivery_quotes table, zone helpers)
-- =============================================================================
--
-- Adds:
--   1. quote_id column to deliveries — links delivery to its pricing snapshot
--   2. create_delivery_quote RPC — authenticated store users call this at
--      submit time to get a stored, binding quote with all required fields
--   3. Updated calculate_delivery_pricing_on_insert trigger — when quote_id
--      is supplied, uses quote snapshot (immutable) instead of recalculating
--   4. validate_and_consume_quote RPC — explicit quote validation if needed
--
-- Pricing immutability guarantee:
--   Once a delivery is created with a quote_id, the payout_amount is set from
--   the quote snapshot and locked by the protect_delivery_pricing_columns trigger.
--   Later Admin price edits do NOT affect existing deliveries.
-- =============================================================================

-- ─── 1. Add quote_id to deliveries ───────────────────────────────────────────

ALTER TABLE deliveries
  ADD COLUMN IF NOT EXISTS quote_id UUID NULL REFERENCES delivery_quotes(id) ON DELETE SET NULL;

COMMENT ON COLUMN deliveries.quote_id IS
  'Trusted pricing quote consumed at delivery creation. '
  'payout_amount is taken from the quote snapshot and is immutable thereafter.';

-- ─── 2. create_delivery_quote — stores quote, returns binding quote_id ────────
--
-- Called by the store app at submit time (not at preview time).
-- Returns a fresh quote with a 10-minute TTL.
-- Required fields (per approved spec):
--   quote_id, store_user_id, zone_id, zone_name, matched_range (from/to),
--   distance_km, distance_source, store_total_amount, platform_fee_amount,
--   rider_earning_amount, currency, expires_at, pricing_version

CREATE OR REPLACE FUNCTION create_delivery_quote(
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
  v_caller_id     UUID := auth.uid();
  v_zone          RECORD;
  v_km            NUMERIC;
  v_price         NUMERIC;
  v_platform_fee  NUMERIC := 5;
  v_range_from    NUMERIC;
  v_range_to      NUMERIC;
  v_pricing_ver   TEXT;
  v_quote_id      UUID;
  n INTEGER; i INTEGER; r JSONB; r_from NUMERIC; r_to NUMERIC; best_to NUMERIC := -1;
BEGIN
  IF v_caller_id IS NULL THEN
    RETURN json_build_object('ok', false, 'error_code', 'not_authenticated');
  END IF;

  IF p_pickup_lat NOT BETWEEN -90  AND 90
  OR p_pickup_lng NOT BETWEEN -180 AND 180
  OR p_dest_lat   NOT BETWEEN -90  AND 90
  OR p_dest_lng   NOT BETWEEN -180 AND 180 THEN
    RETURN json_build_object('ok', false, 'error_code', 'invalid_coordinates');
  END IF;

  -- Resolve pickup zone (pickup-only rule)
  v_zone := _resolve_pickup_zone(p_pickup_lat, p_pickup_lng);
  IF v_zone.error_code IS NOT NULL THEN
    RETURN json_build_object(
      'ok',        false,
      'error_code', v_zone.error_code,
      'error_ar', CASE v_zone.error_code
        WHEN 'pickup_outside_supported_zone' THEN 'موقع الاستلام خارج مناطق التوصيل المدعومة'
        WHEN 'ambiguous_zone'                THEN 'تداخل في مناطق التوصيل — تواصل مع الدعم'
        ELSE v_zone.error_code
      END
    );
  END IF;

  -- Haversine distance (drop-off unrestricted geographically)
  v_km := haversine_km(
    p_pickup_lat::double precision, p_pickup_lng::double precision,
    p_dest_lat::double precision,   p_dest_lng::double precision
  );

  -- Find matching km range in pickup zone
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
      'ok',          false,
      'error_code',  'distance_out_of_range',
      'zone_id',     v_zone.zone_id,
      'zone_name',   v_zone.zone_name,
      'distance_km', ROUND(v_km::NUMERIC, 2),
      'error_ar',    'المسافة خارج نطاق التسعير المحدد لهذه المنطقة'
    );
  END IF;

  -- pricing_version: md5 of km_ranges snapshot — proves which Admin config was active
  v_pricing_ver := md5(v_zone.km_ranges::TEXT);

  -- Store the quote (10-minute TTL, immutable snapshot)
  INSERT INTO delivery_quotes (
    store_user_id, zone_id, zone_name,
    range_from_km, range_to_km,
    pickup_lat, pickup_lng, dest_lat, dest_lng,
    distance_km, distance_source,
    store_total_amount, platform_fee_amount, rider_earning_amount,
    currency, pricing_version
  ) VALUES (
    v_caller_id, v_zone.zone_id, v_zone.zone_name,
    v_range_from, v_range_to,
    p_pickup_lat, p_pickup_lng, p_dest_lat, p_dest_lng,
    ROUND(v_km::NUMERIC, 2), 'haversine_straight_line',
    v_price, v_platform_fee, v_price - v_platform_fee,
    COALESCE(v_zone.currency, 'EGP'), v_pricing_ver
  ) RETURNING id INTO v_quote_id;

  RETURN json_build_object(
    'ok',                  true,
    'quote_id',            v_quote_id,
    'store_user_id',       v_caller_id,
    'zone_id',             v_zone.zone_id,
    'zone_name',           v_zone.zone_name,
    'matched_range',       json_build_object('from_km', v_range_from, 'to_km', v_range_to),
    'distance_km',         ROUND(v_km::NUMERIC, 2),
    'distance_source',     'haversine_straight_line',
    'store_total_amount',  v_price,
    'platform_fee_amount', v_platform_fee,
    'rider_earning_amount', v_price - v_platform_fee,
    'currency',            COALESCE(v_zone.currency, 'EGP'),
    'pricing_version',     v_pricing_ver,
    'expires_at',          (NOW() + INTERVAL '10 minutes')
  );
END;
$$;

GRANT  EXECUTE ON FUNCTION create_delivery_quote(NUMERIC, NUMERIC, NUMERIC, NUMERIC) TO authenticated;
REVOKE EXECUTE ON FUNCTION create_delivery_quote(NUMERIC, NUMERIC, NUMERIC, NUMERIC) FROM anon;

COMMENT ON FUNCTION create_delivery_quote(NUMERIC, NUMERIC, NUMERIC, NUMERIC) IS
  'Stores a binding 10-minute price quote. Returns quote_id + full pricing snapshot. '
  'Must be called at delivery submit time. Pass the returned quote_id to the delivery insert.';

-- ─── 3. validate_and_consume_quote — called by the trigger, also usable directly ─

CREATE OR REPLACE FUNCTION validate_and_consume_quote(
  p_quote_id    UUID,
  p_delivery_id UUID,
  p_store_id    UUID
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_quote RECORD;
BEGIN
  SELECT * INTO v_quote
  FROM delivery_quotes
  WHERE id = p_quote_id
  FOR UPDATE;  -- serialize concurrent attempts

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'error_code', 'quote_invalid');
  END IF;

  IF v_quote.store_user_id <> p_store_id THEN
    RETURN json_build_object('ok', false, 'error_code', 'quote_invalid');
  END IF;

  IF v_quote.expires_at < NOW() THEN
    RETURN json_build_object('ok', false, 'error_code', 'quote_expired');
  END IF;

  IF v_quote.used_at IS NOT NULL THEN
    RETURN json_build_object('ok', false, 'error_code', 'quote_already_used');
  END IF;

  -- Mark consumed
  UPDATE delivery_quotes
  SET    used_at = NOW(), delivery_id = p_delivery_id
  WHERE  id = p_quote_id;

  RETURN json_build_object(
    'ok',                  true,
    'store_total_amount',  v_quote.store_total_amount,
    'platform_fee_amount', v_quote.platform_fee_amount,
    'rider_earning_amount', v_quote.rider_earning_amount,
    'zone_id',             v_quote.zone_id,
    'pricing_version',     v_quote.pricing_version
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION validate_and_consume_quote(UUID, UUID, UUID)
  FROM PUBLIC, anon, authenticated;

-- ─── 4. Update calculate_delivery_pricing_on_insert — quote-aware ─────────────
--
-- When quote_id is provided: validates quote and uses snapshot amounts (immutable).
-- When quote_id is NULL: falls back to real-time zone-based calculation.
-- The protect_delivery_pricing_columns BEFORE UPDATE trigger locks payout_amount
-- after creation, so no further modifications are possible.

CREATE OR REPLACE FUNCTION calculate_delivery_pricing_on_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_quote_result JSON;
  v_zone         RECORD;
  v_km           NUMERIC;
  v_price        NUMERIC;
BEGIN
  IF NEW.pickup_lat IS NULL OR NEW.pickup_lng IS NULL
     OR NEW.dropoff_lat IS NULL OR NEW.dropoff_lng IS NULL THEN
    RAISE EXCEPTION 'pickup_lat, pickup_lng, dropoff_lat, dropoff_lng are required';
  END IF;

  -- ── Path A: quote_id supplied → use immutable snapshot ──────────────────────
  IF NEW.quote_id IS NOT NULL THEN
    v_quote_result := validate_and_consume_quote(NEW.quote_id, NEW.id, NEW.store_user_id);

    IF NOT (v_quote_result->>'ok')::BOOLEAN THEN
      RAISE EXCEPTION 'Quote validation failed: % — request a new quote.',
        v_quote_result->>'error_code';
    END IF;

    NEW.payout_amount    := (v_quote_result->>'store_total_amount')::NUMERIC;
    NEW.commission_amount := NULL;
    RETURN NEW;
  END IF;

  -- ── Path B: no quote_id → real-time zone-based calculation ──────────────────
  -- (admin inserts, legacy support, or future non-quote flows)
  v_zone := _resolve_pickup_zone(NEW.pickup_lat::NUMERIC, NEW.pickup_lng::NUMERIC);
  IF v_zone.error_code IS NOT NULL THEN
    RAISE EXCEPTION 'Delivery rejected (%): configure zones via Admin dashboard.',
      v_zone.error_code;
  END IF;

  v_km    := haversine_km(NEW.pickup_lat, NEW.pickup_lng, NEW.dropoff_lat, NEW.dropoff_lng);
  v_price := lookup_zone_price_from_jsonb(v_zone.km_ranges, v_km::NUMERIC);

  IF v_price IS NULL THEN
    RAISE EXCEPTION
      'Distance %.2f km not covered by any pricing range in zone "%s".',
      v_km, v_zone.zone_name;
  END IF;

  NEW.payout_amount    := v_price;
  NEW.commission_amount := NULL;
  RETURN NEW;
END;
$$;

-- ─── 5. RLS: store can insert delivery_quotes (via create_delivery_quote RPC) ──

CREATE POLICY "store_insert_own_quotes" ON delivery_quotes
  FOR INSERT WITH CHECK (store_user_id = auth.uid());

-- ─── 6. Index for quote expiry cleanup ────────────────────────────────────────

CREATE INDEX IF NOT EXISTS idx_delivery_quotes_expires_at
  ON delivery_quotes (expires_at)
  WHERE used_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_deliveries_quote_id
  ON deliveries (quote_id)
  WHERE quote_id IS NOT NULL;

COMMENT ON FUNCTION validate_and_consume_quote(UUID, UUID, UUID) IS
  'Validates quote ownership, expiry, and single-use; marks it consumed. '
  'Called by the calculate_delivery_pricing_on_insert trigger. Also usable directly.';
