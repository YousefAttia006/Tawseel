-- =============================================================================
-- Test suite 01: Baseline schema and enum correctness
-- Run with: npx supabase test db (requires Docker + db reset)
-- All tests run inside a transaction that is rolled back at the end.
-- =============================================================================
BEGIN;

-- T01: Required enums exist
DO $$ BEGIN
  ASSERT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'app_role'        AND typnamespace = 'public'::regnamespace), 'app_role enum missing';
  ASSERT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'delivery_status' AND typnamespace = 'public'::regnamespace), 'delivery_status enum missing';
  ASSERT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'vehicle_type'    AND typnamespace = 'public'::regnamespace), 'vehicle_type enum missing';
  ASSERT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'approval_status' AND typnamespace = 'public'::regnamespace), 'approval_status enum missing';
END $$;

-- T02: Foundational tables exist
DO $$ BEGIN
  ASSERT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='deliveries'),      'deliveries missing';
  ASSERT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='driver_profiles'), 'driver_profiles missing';
  ASSERT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='store_profiles'),  'store_profiles missing';
  ASSERT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='user_roles'),      'user_roles missing';
  ASSERT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='delivery_events'), 'delivery_events missing';
  ASSERT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='store_credit_ledger'), 'store_credit_ledger missing';
END $$;

-- T03: delivery_events uses canonical columns (actor_id, actor_role, payload — NOT actor_user_id/metadata)
DO $$ BEGIN
  ASSERT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='delivery_events' AND column_name='actor_id'),    'delivery_events.actor_id missing';
  ASSERT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='delivery_events' AND column_name='actor_role'),  'delivery_events.actor_role missing';
  ASSERT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='delivery_events' AND column_name='payload'),     'delivery_events.payload missing';
  ASSERT NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='delivery_events' AND column_name='actor_user_id'), 'delivery_events.actor_user_id must not exist';
  ASSERT NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='delivery_events' AND column_name='metadata'),     'delivery_events.metadata must not exist';
END $$;

-- T04: rider_earnings_review uses canonical columns
DO $$ BEGIN
  ASSERT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='rider_earnings_review' AND column_name='original_earning'),    'original_earning missing';
  ASSERT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='rider_earnings_review' AND column_name='amount_under_review'), 'amount_under_review missing';
  ASSERT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='rider_earnings_review' AND column_name='review_status'),       'review_status missing';
  ASSERT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='rider_earnings_review' AND column_name='review_reason'),       'review_reason missing';
  ASSERT NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='rider_earnings_review' AND column_name='amount'), 'rider_earnings_review.amount must not exist';
  ASSERT NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='rider_earnings_review' AND column_name='status'), 'rider_earnings_review.status must not exist';
END $$;

-- T05: has_role function exists and is security definer
DO $$ BEGIN
  ASSERT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'has_role' AND p.prosecdef = true
  ), 'has_role function missing or not security definer';
END $$;

-- T06: haversine_km function exists and is correct type
DO $$ BEGIN
  ASSERT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'haversine_km'
  ), 'haversine_km function missing';
  -- Verify it returns a sane distance (Cairo to Alexandria ≈ 220 km)
  ASSERT ABS(haversine_km(30.0444, 31.2357, 31.2001, 29.9187) - 180) < 40,
    'haversine_km returns implausible Cairo→Alexandria distance';
END $$;

ROLLBACK;
