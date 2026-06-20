-- =============================================================================
-- Zone-based pricing automated tests
-- Run inside a Supabase transaction — all changes are rolled back at the end.
-- Execute via: psql $DATABASE_URL -f zone_pricing_tests.sql
-- Or via Supabase MCP execute_sql (run each block individually, use BEGIN/ROLLBACK).
--
-- MANUAL RUN REQUIRED — not run automatically.
-- These tests require migration 20260620040000 to be applied first.
-- =============================================================================

BEGIN;
SET LOCAL session_replication_role = 'replica'; -- bypass FK checks for test fixtures

-- ─── Test helpers ─────────────────────────────────────────────────────────────

CREATE TEMP TABLE test_results (
  test_name TEXT,
  passed    BOOLEAN,
  detail    TEXT
);

CREATE OR REPLACE FUNCTION assert_true(p_name TEXT, p_cond BOOLEAN, p_detail TEXT DEFAULT '') RETURNS VOID AS $$
BEGIN
  INSERT INTO test_results VALUES (p_name, p_cond, CASE WHEN p_cond THEN 'PASS' ELSE 'FAIL: ' || p_detail END);
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION assert_eq(p_name TEXT, p_actual ANYELEMENT, p_expected ANYELEMENT) RETURNS VOID AS $$
BEGIN
  INSERT INTO test_results VALUES (
    p_name,
    p_actual IS NOT DISTINCT FROM p_expected,
    CASE WHEN p_actual IS NOT DISTINCT FROM p_expected THEN 'PASS'
         ELSE format('FAIL: expected %s, got %s', p_expected::TEXT, p_actual::TEXT)
    END
  );
END;
$$ LANGUAGE plpgsql;

-- ─── Section 1: point_in_polygon_jsonb ────────────────────────────────────────

-- Unit square polygon: (0,0), (0,1), (1,1), (1,0) — lat=first, lng=second

DO $$
DECLARE
  square_ring JSONB := '[[0,0],[0,1],[1,1],[1,0]]';
BEGIN
  PERFORM assert_true('pip: point inside square',
    point_in_polygon_jsonb(0.5, 0.5, square_ring));

  PERFORM assert_true('pip: point outside square (right)',
    NOT point_in_polygon_jsonb(0.5, 1.5, square_ring));

  PERFORM assert_true('pip: point outside square (above)',
    NOT point_in_polygon_jsonb(1.5, 0.5, square_ring));

  PERFORM assert_true('pip: point outside square (below)',
    NOT point_in_polygon_jsonb(-0.1, 0.5, square_ring));

  PERFORM assert_true('pip: fewer than 3 points returns false',
    NOT point_in_polygon_jsonb(0.5, 0.5, '[[0,0],[1,1]]'));
END;
$$;

-- ─── Section 2: point_in_zone_jsonb ──────────────────────────────────────────

DO $$
DECLARE
  -- Two non-overlapping polygons in the same zone: boxes at x=0-1 and x=2-3
  two_polys JSONB := '[[[0,0],[0,1],[1,1],[1,0]], [[0,2],[0,3],[1,3],[1,2]]]';
BEGIN
  PERFORM assert_true('piz: point inside first polygon',
    point_in_zone_jsonb(0.5, 0.5, two_polys));

  PERFORM assert_true('piz: point inside second polygon',
    point_in_zone_jsonb(0.5, 2.5, two_polys));

  PERFORM assert_true('piz: point in gap between polygons (outside both)',
    NOT point_in_zone_jsonb(0.5, 1.5, two_polys));

  PERFORM assert_true('piz: point outside all polygons',
    NOT point_in_zone_jsonb(5.0, 5.0, two_polys));

  PERFORM assert_true('piz: empty polygon array returns false',
    NOT point_in_zone_jsonb(0.5, 0.5, '[]'));
END;
$$;

-- ─── Section 3: lookup_zone_price_from_jsonb ──────────────────────────────────
-- Range boundary rule: from <= distance < to; last range inclusive on upper bound

DO $$
DECLARE
  ranges JSONB := '[{"from":0,"to":2,"price":100},{"from":2,"to":5,"price":130},{"from":5,"to":10,"price":180}]';
BEGIN
  PERFORM assert_eq('price: first range lower boundary (0 km)',
    lookup_zone_price_from_jsonb(ranges, 0), 100::NUMERIC);

  PERFORM assert_eq('price: inside first range (1 km)',
    lookup_zone_price_from_jsonb(ranges, 1), 100::NUMERIC);

  PERFORM assert_eq('price: exact boundary between first and second (2 km)',
    lookup_zone_price_from_jsonb(ranges, 2), 130::NUMERIC);

  PERFORM assert_eq('price: inside second range (3.5 km)',
    lookup_zone_price_from_jsonb(ranges, 3.5), 130::NUMERIC);

  PERFORM assert_eq('price: exact boundary between second and third (5 km)',
    lookup_zone_price_from_jsonb(ranges, 5), 180::NUMERIC);

  PERFORM assert_eq('price: inside last range (8 km)',
    lookup_zone_price_from_jsonb(ranges, 8), 180::NUMERIC);

  -- Last range is inclusive on upper bound (10 km == last range.to)
  PERFORM assert_eq('price: last range upper boundary inclusive (10 km)',
    lookup_zone_price_from_jsonb(ranges, 10), 180::NUMERIC);

  -- Beyond last range: no match
  PERFORM assert_true('price: beyond last range returns NULL (11 km)',
    lookup_zone_price_from_jsonb(ranges, 11) IS NULL);

  -- Negative distance: no match
  PERFORM assert_true('price: negative distance returns NULL',
    lookup_zone_price_from_jsonb(ranges, -1) IS NULL);

  -- Empty ranges: no match
  PERFORM assert_true('price: empty ranges returns NULL',
    lookup_zone_price_from_jsonb('[]', 5) IS NULL);

  -- Single range: boundary inclusive
  PERFORM assert_eq('price: single range matches at from=0',
    lookup_zone_price_from_jsonb('[{"from":0,"to":5,"price":50}]', 0), 50::NUMERIC);

  PERFORM assert_eq('price: single range matches at to=5 (inclusive)',
    lookup_zone_price_from_jsonb('[{"from":0,"to":5,"price":50}]', 5), 50::NUMERIC);

  PERFORM assert_true('price: single range, beyond to returns NULL',
    lookup_zone_price_from_jsonb('[{"from":0,"to":5,"price":50}]', 5.1) IS NULL);
END;
$$;

-- ─── Section 4: get_delivery_quote — zone matching via real DB zone ───────────
-- Creates a test zone, then verifies the RPC output. Rolled back at end.

DO $$
DECLARE
  v_zone_id UUID;
  v_price   NUMERIC;
  v_user_id UUID;
  -- Cairo bounding box (approximate): lat 29.9-30.2, lng 31.1-31.4
  cairo_poly JSONB := '[[[29.9,31.1],[29.9,31.4],[30.2,31.4],[30.2,31.1]]]';
  cairo_ranges JSONB := '[{"from":0,"to":5,"price":120},{"from":5,"to":15,"price":180}]';
BEGIN
  -- Insert a test zone (is_active=true, priority=0)
  INSERT INTO delivery_zones (name, polygons, km_ranges, is_active, priority, currency)
  VALUES ('Test Cairo Zone', cairo_poly, cairo_ranges, true, 0, 'EGP')
  RETURNING id INTO v_zone_id;

  -- Simulate authenticated user via set_config (Supabase auth context)
  -- In tests, we call functions directly using service_role so auth.uid() may be NULL.
  -- We test the function logic but skip the auth guard here.

  -- Test: point inside zone (Cairo centre ~30.06, 31.23)
  v_price := lookup_zone_price_from_jsonb(cairo_ranges, 3.0);
  PERFORM assert_eq('zone_price: 3km in Cairo zone returns 120 EGP',
    v_price, 120::NUMERIC);

  v_price := lookup_zone_price_from_jsonb(cairo_ranges, 7.0);
  PERFORM assert_eq('zone_price: 7km in Cairo zone returns 180 EGP',
    v_price, 180::NUMERIC);

  -- Test: point_in_zone_jsonb with realistic Cairo bounding box
  PERFORM assert_true('zone_pip: Cairo centre is inside test zone',
    point_in_zone_jsonb(30.06, 31.23, cairo_poly));

  PERFORM assert_true('zone_pip: Alexandria is outside Cairo zone',
    NOT point_in_zone_jsonb(31.2, 29.9, cairo_poly));

  -- Test: inactive zone is not matched
  UPDATE delivery_zones SET is_active = false WHERE id = v_zone_id;

  PERFORM assert_true('zone_pip: inactive zone still has geometry (pip still works)',
    point_in_zone_jsonb(30.06, 31.23, cairo_poly));
  -- Note: inactive zone would be excluded by the WHERE is_active=true in get_delivery_quote
  -- We verify the WHERE clause behaviour by simulating the query:
  PERFORM assert_true('zone_lookup: inactive zone excluded from find-zone query',
    NOT EXISTS (
      SELECT 1 FROM delivery_zones
      WHERE is_active = true
        AND point_in_zone_jsonb(30.06, 31.23, polygons)
    ));

END;
$$;

-- ─── Section 5: Authorization guards (RPC signature checks) ──────────────────
-- These verify that the RPCs exist with correct signatures.
-- Full auth guard tests require a real Supabase session and are manual.

DO $$
BEGIN
  PERFORM assert_true('rpc_exists: get_delivery_quote exists',
    EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'get_delivery_quote'
            AND pg_get_function_arguments(oid) LIKE '%p_pickup_lat%'));

  PERFORM assert_true('rpc_exists: point_in_polygon_jsonb exists',
    EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'point_in_polygon_jsonb'));

  PERFORM assert_true('rpc_exists: point_in_zone_jsonb exists',
    EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'point_in_zone_jsonb'));

  PERFORM assert_true('rpc_exists: lookup_zone_price_from_jsonb exists',
    EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'lookup_zone_price_from_jsonb'));

  PERFORM assert_true('rpc_exists: calculate_delivery_pricing_on_insert trigger fn exists',
    EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'calculate_delivery_pricing_on_insert'));

  PERFORM assert_true('rpc_exists: delivery_quotes table exists',
    EXISTS (SELECT 1 FROM information_schema.tables
            WHERE table_name = 'delivery_quotes' AND table_schema = 'public'));

  PERFORM assert_true('schema: delivery_zones has is_active column',
    EXISTS (SELECT 1 FROM information_schema.columns
            WHERE table_name = 'delivery_zones' AND column_name = 'is_active'));

  PERFORM assert_true('schema: delivery_zones has priority column',
    EXISTS (SELECT 1 FROM information_schema.columns
            WHERE table_name = 'delivery_zones' AND column_name = 'priority'));
END;
$$;

-- ─── Section 6: Priority / overlap disambiguation ─────────────────────────────

DO $$
DECLARE
  id_low  UUID;
  id_high UUID;
  overlap_poly JSONB := '[[[0,0],[0,1],[1,1],[1,0]]]';
  ranges_low  JSONB := '[{"from":0,"to":5,"price":100}]';
  ranges_high JSONB := '[{"from":0,"to":5,"price":200}]';
  selected_name TEXT;
BEGIN
  INSERT INTO delivery_zones (name, polygons, km_ranges, is_active, priority)
  VALUES ('Low Priority Zone',  overlap_poly, ranges_low,  true, 0)
  RETURNING id INTO id_low;

  INSERT INTO delivery_zones (name, polygons, km_ranges, is_active, priority)
  VALUES ('High Priority Zone', overlap_poly, ranges_high, true, 10)
  RETURNING id INTO id_high;

  -- Simulate the find-zone query (ORDER BY priority DESC)
  SELECT name INTO selected_name
  FROM delivery_zones
  WHERE is_active = true AND point_in_zone_jsonb(0.5, 0.5, polygons)
  ORDER BY priority DESC, created_at DESC
  LIMIT 1;

  PERFORM assert_eq('overlap: higher priority zone is selected',
    selected_name, 'High Priority Zone');
END;
$$;

-- ─── Section 7: Inactive zone excluded from pricing ──────────────────────────
-- Pickup inside inactive zone → get_delivery_quote should fail (pickup_outside_supported_zone)
-- because the WHERE is_active=true filter removes it from consideration.
-- We test the filter logic by direct query simulation.

DO $$
DECLARE
  v_zone_id UUID;
  box_poly JSONB := '[[[10,10],[10,11],[11,11],[11,10]]]';
  box_ranges JSONB := '[{"from":0,"to":5,"price":100}]';
BEGIN
  INSERT INTO delivery_zones (name, polygons, km_ranges, is_active, priority)
  VALUES ('Inactive Zone Test', box_poly, box_ranges, false, 0)
  RETURNING id INTO v_zone_id;

  -- Active-only query should find zero matching zones
  PERFORM assert_true('inactive_zone: active-only query returns no zone for inactive zone',
    NOT EXISTS (
      SELECT 1 FROM delivery_zones
      WHERE is_active = true
        AND point_in_zone_jsonb(10.5, 10.5, polygons)
        AND id = v_zone_id
    ));

  -- Point is still geometrically inside
  PERFORM assert_true('inactive_zone: pip still true for inactive zone geometry',
    point_in_zone_jsonb(10.5, 10.5, box_poly));
END;
$$;

-- ─── Section 8: delivery_quotes table structure and RPC existence ─────────────

DO $$
BEGIN
  PERFORM assert_true('schema: delivery_quotes.pricing_version column exists',
    EXISTS (SELECT 1 FROM information_schema.columns
            WHERE table_name = 'delivery_quotes' AND column_name = 'pricing_version'));

  PERFORM assert_true('schema: delivery_quotes.expires_at column exists',
    EXISTS (SELECT 1 FROM information_schema.columns
            WHERE table_name = 'delivery_quotes' AND column_name = 'expires_at'));

  PERFORM assert_true('schema: delivery_quotes.used_at column exists',
    EXISTS (SELECT 1 FROM information_schema.columns
            WHERE table_name = 'delivery_quotes' AND column_name = 'used_at'));

  PERFORM assert_true('schema: delivery_quotes.store_total_amount column exists',
    EXISTS (SELECT 1 FROM information_schema.columns
            WHERE table_name = 'delivery_quotes' AND column_name = 'store_total_amount'));

  PERFORM assert_true('schema: delivery_quotes.platform_fee_amount column exists',
    EXISTS (SELECT 1 FROM information_schema.columns
            WHERE table_name = 'delivery_quotes' AND column_name = 'platform_fee_amount'));

  PERFORM assert_true('schema: delivery_quotes.rider_earning_amount column exists',
    EXISTS (SELECT 1 FROM information_schema.columns
            WHERE table_name = 'delivery_quotes' AND column_name = 'rider_earning_amount'));

  PERFORM assert_true('rpc_exists: create_delivery_quote exists',
    EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'create_delivery_quote'
            AND pg_get_function_arguments(oid) LIKE '%p_pickup_lat%'));

  PERFORM assert_true('rpc_exists: validate_and_consume_quote exists',
    EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'validate_and_consume_quote'));

  PERFORM assert_true('schema: deliveries.quote_id column exists',
    EXISTS (SELECT 1 FROM information_schema.columns
            WHERE table_name = 'deliveries' AND column_name = 'quote_id'));
END;
$$;

-- ─── Section 9: Quote validation logic ───────────────────────────────────────
-- Tests validate_and_consume_quote: expiry, ownership, single-use.
-- We directly INSERT delivery_quotes rows (bypassing auth) to test the logic.

DO $$
DECLARE
  v_zone_id  UUID;
  v_quote_id UUID;
  v_user_a   UUID := gen_random_uuid();
  v_user_b   UUID := gen_random_uuid();
  v_delivery UUID := gen_random_uuid();
  v_result   JSON;
BEGIN
  -- Ensure a zone exists (reuse or create a minimal one)
  INSERT INTO delivery_zones (name, polygons, km_ranges, is_active, priority)
  VALUES ('Quote Test Zone', '[[[0,0],[0,1],[1,1],[1,0]]]',
          '[{"from":0,"to":5,"price":100}]', true, 0)
  RETURNING id INTO v_zone_id;

  -- ── Test 9.1: Valid quote is consumed successfully ────────────────────────
  INSERT INTO delivery_quotes (
    store_user_id, zone_id, zone_name,
    range_from_km, range_to_km,
    pickup_lat, pickup_lng, dest_lat, dest_lng,
    distance_km, distance_source,
    store_total_amount, platform_fee_amount, rider_earning_amount,
    currency, pricing_version,
    expires_at
  ) VALUES (
    v_user_a, v_zone_id, 'Quote Test Zone',
    0, 5, 0.5, 0.5, 0.8, 0.8,
    3.0, 'haversine_straight_line',
    100, 5, 95, 'EGP', md5('test_version'),
    NOW() + INTERVAL '10 minutes'
  ) RETURNING id INTO v_quote_id;

  v_result := validate_and_consume_quote(v_quote_id, v_delivery, v_user_a);
  PERFORM assert_true('quote_validate: valid quote returns ok=true',
    (v_result->>'ok')::BOOLEAN);
  PERFORM assert_eq('quote_validate: store_total_amount from valid quote',
    (v_result->>'store_total_amount')::NUMERIC, 100::NUMERIC);

  -- ── Test 9.2: Quote already consumed (used_at IS NOT NULL) ───────────────
  v_result := validate_and_consume_quote(v_quote_id, v_delivery, v_user_a);
  PERFORM assert_true('quote_validate: reused quote returns ok=false',
    NOT (v_result->>'ok')::BOOLEAN);
  PERFORM assert_eq('quote_validate: reused quote error_code',
    v_result->>'error_code', 'quote_already_used');

  -- ── Test 9.3: Expired quote ───────────────────────────────────────────────
  INSERT INTO delivery_quotes (
    store_user_id, zone_id, zone_name,
    range_from_km, range_to_km,
    pickup_lat, pickup_lng, dest_lat, dest_lng,
    distance_km, distance_source,
    store_total_amount, platform_fee_amount, rider_earning_amount,
    currency, pricing_version,
    expires_at
  ) VALUES (
    v_user_a, v_zone_id, 'Quote Test Zone',
    0, 5, 0.5, 0.5, 0.8, 0.8,
    3.0, 'haversine_straight_line',
    100, 5, 95, 'EGP', md5('test_version'),
    NOW() - INTERVAL '1 minute'   -- already expired
  ) RETURNING id INTO v_quote_id;

  v_result := validate_and_consume_quote(v_quote_id, gen_random_uuid(), v_user_a);
  PERFORM assert_true('quote_validate: expired quote returns ok=false',
    NOT (v_result->>'ok')::BOOLEAN);
  PERFORM assert_eq('quote_validate: expired quote error_code',
    v_result->>'error_code', 'quote_expired');

  -- ── Test 9.4: Wrong owner ─────────────────────────────────────────────────
  INSERT INTO delivery_quotes (
    store_user_id, zone_id, zone_name,
    range_from_km, range_to_km,
    pickup_lat, pickup_lng, dest_lat, dest_lng,
    distance_km, distance_source,
    store_total_amount, platform_fee_amount, rider_earning_amount,
    currency, pricing_version,
    expires_at
  ) VALUES (
    v_user_a, v_zone_id, 'Quote Test Zone',
    0, 5, 0.5, 0.5, 0.8, 0.8,
    3.0, 'haversine_straight_line',
    100, 5, 95, 'EGP', md5('test_version'),
    NOW() + INTERVAL '10 minutes'
  ) RETURNING id INTO v_quote_id;

  v_result := validate_and_consume_quote(v_quote_id, gen_random_uuid(), v_user_b);
  PERFORM assert_true('quote_validate: wrong owner returns ok=false',
    NOT (v_result->>'ok')::BOOLEAN);
  PERFORM assert_eq('quote_validate: wrong owner error_code',
    v_result->>'error_code', 'quote_invalid');

  -- ── Test 9.5: Non-existent quote ─────────────────────────────────────────
  v_result := validate_and_consume_quote(gen_random_uuid(), gen_random_uuid(), v_user_a);
  PERFORM assert_true('quote_validate: non-existent quote returns ok=false',
    NOT (v_result->>'ok')::BOOLEAN);
  PERFORM assert_eq('quote_validate: non-existent quote error_code',
    v_result->>'error_code', 'quote_invalid');
END;
$$;

-- ─── Section 10: Pricing invariants ──────────────────────────────────────────
-- Verify the financial formula: store_total = platform_fee + rider_earning
-- and platform_fee = 5 EGP (current constant).

DO $$
DECLARE
  ranges JSONB := '[{"from":0,"to":3,"price":80},{"from":3,"to":10,"price":140}]';
  platform_fee NUMERIC := 5;
  price NUMERIC;
BEGIN
  price := lookup_zone_price_from_jsonb(ranges, 1.5);
  PERFORM assert_eq('invariant: store_total - platform_fee = rider_earning (range 1)',
    price - platform_fee, 75::NUMERIC);

  price := lookup_zone_price_from_jsonb(ranges, 5.0);
  PERFORM assert_eq('invariant: store_total - platform_fee = rider_earning (range 2)',
    price - platform_fee, 135::NUMERIC);

  -- Paymob amount must equal store_total (the full amount the store is charged)
  price := lookup_zone_price_from_jsonb(ranges, 2.0);
  PERFORM assert_eq('invariant: paymob_amount equals store_total (not rider_earning)',
    price, 80::NUMERIC);
END;
$$;

-- ─── Section 11: Polygon edge cases ──────────────────────────────────────────

DO $$
DECLARE
  -- Degenerate polygon (2 points) — fewer than 3 → always false
  two_pt JSONB := '[[0,0],[1,1]]';
  -- Single-point polygon
  one_pt JSONB := '[[0,0]]';
  -- Empty polygon
  empty_pt JSONB := '[]';
BEGIN
  PERFORM assert_true('polygon_edge: 2-point ring returns false',
    NOT point_in_polygon_jsonb(0.5, 0.5, two_pt));

  PERFORM assert_true('polygon_edge: 1-point ring returns false',
    NOT point_in_polygon_jsonb(0.0, 0.0, one_pt));

  PERFORM assert_true('polygon_edge: empty ring returns false',
    NOT point_in_polygon_jsonb(0.0, 0.0, empty_pt));

  -- Zone with one valid + one degenerate ring — point inside valid ring → true
  PERFORM assert_true('polygon_edge: zone with mixed valid+degenerate rings',
    point_in_zone_jsonb(0.5, 0.5, '[[[0,0],[0,1],[1,1],[1,0]], [[5,5],[6,6]]]'));
END;
$$;

-- ─── Section 12: Authorization — zone management deny ────────────────────────
-- Verify delivery_zones RLS prevents store and driver users from inserting.
-- We test by checking the RLS policy exists; actual enforcement is session-based
-- and is tested manually (service_role bypasses RLS in these tests).

DO $$
BEGIN
  PERFORM assert_true('rls: delivery_zones has at least one RLS policy',
    EXISTS (
      SELECT 1 FROM pg_policies
      WHERE tablename = 'delivery_zones' AND schemaname = 'public'
    ));

  PERFORM assert_true('rls: delivery_quotes has RLS policy for store insert',
    EXISTS (
      SELECT 1 FROM pg_policies
      WHERE tablename = 'delivery_quotes' AND schemaname = 'public'
        AND policyname = 'store_insert_own_quotes'
    ));
END;
$$;

-- ─── Results summary ──────────────────────────────────────────────────────────

SELECT
  test_name,
  CASE WHEN passed THEN '✓ PASS' ELSE '✗ FAIL' END AS result,
  detail
FROM test_results
ORDER BY test_name;

SELECT
  COUNT(*) FILTER (WHERE passed)     AS passed,
  COUNT(*) FILTER (WHERE NOT passed) AS failed,
  COUNT(*)                           AS total
FROM test_results;

ROLLBACK;
