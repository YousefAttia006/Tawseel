-- Road-distance pricing (replaces straight-line haversine for the price the
-- customer sees and pays).
--
-- PROBLEM: get_delivery_quote / create_delivery_quote priced by haversine
-- (straight-line) distance. A 2.5 km straight line can be a 6 km drive, so the
-- store was charged for far less than the rider actually drives.
--
-- DESIGN (server-authoritative): the real road distance is computed by Google
-- Routes API *inside the `delivery-quote` Edge Function* (service_role) and
-- passed in here. The client never supplies the distance, so it cannot be faked
-- to lower the price. These functions are therefore executable by service_role
-- ONLY. When p_distance_km IS NULL (Google unavailable) they transparently fall
-- back to haversine, so a quote is never hard-blocked by a routing outage.
--
-- Zone resolution + km_ranges pricing are unchanged and remain authoritative.

-- ─── get_delivery_quote_road — preview (does NOT store) ──────────────────────

CREATE OR REPLACE FUNCTION get_delivery_quote_road(
  p_store_user_id UUID,
  p_pickup_lat    NUMERIC,
  p_pickup_lng    NUMERIC,
  p_dest_lat      NUMERIC,
  p_dest_lng      NUMERIC,
  p_distance_km   NUMERIC DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_zone          RECORD;
  v_km            NUMERIC;
  v_source        TEXT;
  v_price         NUMERIC;
  v_platform_fee  NUMERIC := 5;
  v_range_from    NUMERIC;
  v_range_to      NUMERIC;
  n INTEGER; i INTEGER; r JSONB; r_from NUMERIC; r_to NUMERIC; best_to NUMERIC := -1;
BEGIN
  IF p_store_user_id IS NULL THEN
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

  -- Road distance from Google when provided; haversine fallback otherwise.
  IF p_distance_km IS NOT NULL AND p_distance_km >= 0 THEN
    v_km := p_distance_km; v_source := 'google_road';
  ELSE
    v_km := haversine_km(p_pickup_lat::double precision, p_pickup_lng::double precision,
                         p_dest_lat::double precision,   p_dest_lng::double precision);
    v_source := 'haversine_straight_line';
  END IF;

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
      'distance_km', ROUND(v_km::NUMERIC, 2), 'distance_source', v_source,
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
    'distance_source',     v_source
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION get_delivery_quote_road(UUID, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION get_delivery_quote_road(UUID, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC)
  TO service_role;

COMMENT ON FUNCTION get_delivery_quote_road(UUID, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC) IS
  'Preview quote priced by Google road distance (service_role only — called by the '
  'delivery-quote Edge Function). Falls back to haversine when p_distance_km is NULL.';

-- ─── create_delivery_quote_road — binding (stores a 10-minute snapshot) ──────

CREATE OR REPLACE FUNCTION create_delivery_quote_road(
  p_store_user_id UUID,
  p_pickup_lat    NUMERIC,
  p_pickup_lng    NUMERIC,
  p_dest_lat      NUMERIC,
  p_dest_lng      NUMERIC,
  p_distance_km   NUMERIC DEFAULT NULL
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_zone          RECORD;
  v_km            NUMERIC;
  v_source        TEXT;
  v_price         NUMERIC;
  v_platform_fee  NUMERIC := 5;
  v_range_from    NUMERIC;
  v_range_to      NUMERIC;
  v_pricing_ver   TEXT;
  v_quote_id      UUID;
  n INTEGER; i INTEGER; r JSONB; r_from NUMERIC; r_to NUMERIC; best_to NUMERIC := -1;
BEGIN
  IF p_store_user_id IS NULL THEN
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

  IF p_distance_km IS NOT NULL AND p_distance_km >= 0 THEN
    v_km := p_distance_km; v_source := 'google_road';
  ELSE
    v_km := haversine_km(
      p_pickup_lat::double precision, p_pickup_lng::double precision,
      p_dest_lat::double precision,   p_dest_lng::double precision);
    v_source := 'haversine_straight_line';
  END IF;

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
      'distance_source', v_source,
      'error_ar',    'المسافة خارج نطاق التسعير المحدد لهذه المنطقة'
    );
  END IF;

  v_pricing_ver := md5(v_zone.km_ranges::TEXT);

  INSERT INTO delivery_quotes (
    store_user_id, zone_id, zone_name,
    range_from_km, range_to_km,
    pickup_lat, pickup_lng, dest_lat, dest_lng,
    distance_km, distance_source,
    store_total_amount, platform_fee_amount, rider_earning_amount,
    currency, pricing_version
  ) VALUES (
    p_store_user_id, v_zone.zone_id, v_zone.zone_name,
    v_range_from, v_range_to,
    p_pickup_lat, p_pickup_lng, p_dest_lat, p_dest_lng,
    ROUND(v_km::NUMERIC, 2), v_source,
    v_price, v_platform_fee, v_price - v_platform_fee,
    COALESCE(v_zone.currency, 'EGP'), v_pricing_ver
  ) RETURNING id INTO v_quote_id;

  RETURN json_build_object(
    'ok',                  true,
    'quote_id',            v_quote_id,
    'store_user_id',       p_store_user_id,
    'zone_id',             v_zone.zone_id,
    'zone_name',           v_zone.zone_name,
    'matched_range',       json_build_object('from_km', v_range_from, 'to_km', v_range_to),
    'distance_km',         ROUND(v_km::NUMERIC, 2),
    'distance_source',     v_source,
    'store_total_amount',  v_price,
    'platform_fee_amount', v_platform_fee,
    'rider_earning_amount', v_price - v_platform_fee,
    'currency',            COALESCE(v_zone.currency, 'EGP'),
    'pricing_version',     v_pricing_ver,
    'expires_at',          (NOW() + INTERVAL '10 minutes')
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION create_delivery_quote_road(UUID, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION create_delivery_quote_road(UUID, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC)
  TO service_role;

COMMENT ON FUNCTION create_delivery_quote_road(UUID, NUMERIC, NUMERIC, NUMERIC, NUMERIC, NUMERIC) IS
  'Binding stored quote priced by Google road distance (service_role only — called '
  'by the delivery-quote Edge Function). Falls back to haversine when p_distance_km is NULL.';
