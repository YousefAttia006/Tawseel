-- Migration: Tawseel real pricing formula
-- Pricing rules (as of 2026-06-20):
--   0–2 km  : 100 EGP flat delivery fee
--   >2 km   : 100 EGP + CEIL(km - 2) * 10 EGP per additional km
--   Max      : 15 km  (beyond this, order is rejected)
--   Platform : +5 EGP on every delivery
-- Total = delivery_fee + platform_fee
--
-- MANUAL APPLY REQUIRED: do not auto-apply to production.
-- Run via Supabase dashboard or MCP after review.

-- 1. Replace lookup_delivery_price with formula-based implementation
CREATE OR REPLACE FUNCTION lookup_delivery_price(p_km NUMERIC)
RETURNS NUMERIC
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_base_fee     NUMERIC := 100;   -- flat fee for first 2 km
  v_per_km_fee   NUMERIC := 10;    -- per whole km above 2
  v_platform_fee NUMERIC := 5;     -- added to every delivery
  v_km_capped    NUMERIC;
  v_delivery_fee NUMERIC;
BEGIN
  IF p_km < 0 THEN
    RAISE EXCEPTION 'Invalid distance: %', p_km;
  END IF;

  -- Enforce maximum distance
  IF p_km > 15 THEN
    RAISE EXCEPTION 'Distance % km exceeds maximum delivery range of 15 km', ROUND(p_km, 2);
  END IF;

  v_km_capped := p_km;

  IF v_km_capped <= 2 THEN
    v_delivery_fee := v_base_fee;
  ELSE
    -- Charge for each full km above 2 (ceiling rounds up partial km)
    v_delivery_fee := v_base_fee + CEIL(v_km_capped - 2) * v_per_km_fee;
  END IF;

  RETURN v_delivery_fee + v_platform_fee;
END;
$$;

-- Restrict direct access — only SECURITY DEFINER functions and service_role should call this
REVOKE EXECUTE ON FUNCTION lookup_delivery_price(NUMERIC) FROM PUBLIC, anon, authenticated;

-- 2. Trusted server-side quote RPC callable by authenticated app users
--    Returns distance + itemised price breakdown.
--    The client must call this before creating a delivery to show the user the real price.
--    The BEFORE INSERT trigger on deliveries enforces the same formula independently.
CREATE OR REPLACE FUNCTION get_delivery_quote(
  p_pickup_lat  NUMERIC,
  p_pickup_lng  NUMERIC,
  p_dest_lat    NUMERIC,
  p_dest_lng    NUMERIC
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_km           NUMERIC;
  v_delivery_fee NUMERIC;
  v_platform_fee NUMERIC := 5;
  v_total        NUMERIC;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  v_km := haversine_km(p_pickup_lat, p_pickup_lng, p_dest_lat, p_dest_lng);

  IF v_km > 15 THEN
    RETURN json_build_object(
      'ok',           false,
      'error',        'Distance exceeds maximum delivery range of 15 km',
      'distance_km',  ROUND(v_km, 2)
    );
  END IF;

  v_total        := lookup_delivery_price(v_km);
  v_delivery_fee := v_total - v_platform_fee;

  RETURN json_build_object(
    'ok',           true,
    'distance_km',  ROUND(v_km, 2),
    'delivery_fee', v_delivery_fee,
    'platform_fee', v_platform_fee,
    'total',        v_total
  );
END;
$$;

GRANT EXECUTE ON FUNCTION get_delivery_quote(NUMERIC, NUMERIC, NUMERIC, NUMERIC) TO authenticated;

-- 3. Replace legacy delivery_pricing seed row with reference rows matching the formula
--    (informational only — the trigger uses lookup_delivery_price, not this table directly)
TRUNCATE TABLE delivery_pricing;
INSERT INTO delivery_pricing (km_from, km_to, price) VALUES
  (0,  2,  105),   -- 100 delivery + 5 platform
  (2,  3,  115),   -- 100 + 1*10 + 5
  (3,  4,  125),
  (4,  5,  135),
  (5,  6,  145),
  (6,  7,  155),
  (7,  8,  165),
  (8,  9,  175),
  (9,  10, 185),
  (10, 11, 195),
  (11, 12, 205),
  (12, 13, 215),
  (13, 14, 225),
  (14, 15, 235);

COMMENT ON FUNCTION lookup_delivery_price(NUMERIC) IS
  'Returns total delivery price (EGP) for a given distance. 100 EGP base (0–2 km), +10 EGP per km above 2 (ceiling), max 15 km, +5 EGP platform fee.';

COMMENT ON FUNCTION get_delivery_quote(NUMERIC, NUMERIC, NUMERIC, NUMERIC) IS
  'Trusted server-side price quote for store users. Returns JSON with distance_km, delivery_fee, platform_fee, total. Rejects > 15 km.';
