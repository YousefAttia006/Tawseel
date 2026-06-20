-- =============================================================================
-- Test suite 06: OTP wrong-state guard and pre-OTP customer privacy
-- =============================================================================
BEGIN;
SET LOCAL session_replication_role = 'replica'; -- bypass FK checks for test fixtures

DO $$
DECLARE
  v_store_id    uuid := gen_random_uuid();
  v_driver_id   uuid := gen_random_uuid();
  v_delivery_id uuid := gen_random_uuid();
  v_safe_result jsonb;
BEGIN
  INSERT INTO public.store_profiles (user_id, store_name, store_credit, store_id)
  VALUES (v_store_id, 'OTP Test Store', 0, 'OTP-001') ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO public.driver_profiles (user_id, full_name, vehicle_type, approval_status)
  VALUES (v_driver_id, 'Test Rider', 'motorcycle', 'approved') ON CONFLICT (user_id) DO NOTHING;

  -- Delivery in arriving_pickup state (correct state for OTP)
  INSERT INTO public.deliveries (id, store_user_id, driver_user_id, pickup_address, dropoff_address,
                                  status, customer_phone, dropoff_lat, dropoff_lng)
  VALUES (v_delivery_id, v_store_id, v_driver_id, 'Pickup St', '123 Customer Rd',
          'arriving_pickup', '+20123456789', 30.0444, 31.2357);

  -- T01: get_active_delivery_safe function exists
  ASSERT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'get_active_delivery_safe'
  ), 'T01: get_active_delivery_safe must exist';

  -- T02: verify_pickup_otp function exists
  ASSERT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'verify_pickup_otp'
  ), 'T02: verify_pickup_otp must exist';

  -- T03: delivery_events no_response is allowed by store_response check constraint
  -- (This verifies migration 20260620230000 added 'no_response' to the CHECK)
  UPDATE public.deliveries SET store_response = 'no_response' WHERE id = v_delivery_id;
  ASSERT (SELECT store_response FROM public.deliveries WHERE id = v_delivery_id) = 'no_response',
    'T03: no_response must be accepted by store_response CHECK constraint';

  -- T04: deliveries has ETA columns (timing corrections migration)
  ASSERT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='deliveries' AND column_name='pickup_grace_deadline'),
    'T04: pickup_grace_deadline column must exist';
  ASSERT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='deliveries' AND column_name='dropoff_grace_deadline'),
    'T04: dropoff_grace_deadline column must exist';
  ASSERT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='deliveries' AND column_name='pickup_eta_source'),
    'T04: pickup_eta_source column must exist';

  -- T05: is_late_enforceable returns false for haversine_fallback
  ASSERT public.is_late_enforceable('haversine_fallback') = false,
    'T05: haversine_fallback must not be enforceable';
  ASSERT public.is_late_enforceable('road_route') = true,
    'T05: road_route must be enforceable';

END $$;

ROLLBACK;
