-- =============================================================================
-- FPD-001 complete_delivery_atomic + FPD-002 admin financial audit
-- =============================================================================
BEGIN;
SET LOCAL session_replication_role = 'replica'; -- bypass FK + disable triggers for fixtures

-- ── FPD-001: completion RPC ──────────────────────────────────────────────────
DO $$
DECLARE
  v_driver uuid := gen_random_uuid();
  v_store  uuid := gen_random_uuid();
  v_del    uuid := gen_random_uuid();
  v_res    json;
BEGIN
  INSERT INTO driver_profiles (user_id, approval_status, trial_deliveries_completed, total_deliveries, balance, vehicle_type)
  VALUES (v_driver, 'approved', 0, 0, 0, 'motorcycle');   -- trial path

  INSERT INTO deliveries (id, store_user_id, driver_user_id, pickup_address, dropoff_address,
                          status, store_total_amount, arrived_dropoff_at)
  VALUES (v_del, v_store, v_driver, 'P', 'D', 'en_route', 105, now());

  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', v_driver::text, 'role', 'authenticated')::text, true);

  -- T01: completion succeeds, earning = store_total - platform_fee (105 - 5)
  v_res := complete_delivery_atomic(v_del);
  ASSERT (v_res->>'ok')::boolean = true, 'T01: completion should succeed';
  ASSERT (v_res->>'rider_earning')::numeric = 100, 'T01: earning must be 100';
  ASSERT (SELECT status::text FROM deliveries WHERE id = v_del) = 'delivered', 'T01: status delivered';

  -- T02: earning ledger created exactly once
  ASSERT (SELECT count(*) FROM driver_balance_transactions
          WHERE delivery_id = v_del AND type = 'rider_earning') = 1, 'T02: one earning row';

  -- T03: delivered event created exactly once
  ASSERT (SELECT count(*) FROM delivery_events
          WHERE delivery_id = v_del AND event_type = 'delivered') = 1, 'T03: one delivered event';

  -- T04: idempotent re-call returns already_delivered without duplicate side-effects
  v_res := complete_delivery_atomic(v_del);
  ASSERT (v_res->>'ok')::boolean = true, 'T04: re-call ok';
  ASSERT v_res->>'reason' = 'already_delivered', 'T04: idempotent reason';
  ASSERT (SELECT count(*) FROM driver_balance_transactions
          WHERE delivery_id = v_del AND type = 'rider_earning') = 1, 'T04: still one earning row';
  ASSERT (SELECT count(*) FROM delivery_events
          WHERE delivery_id = v_del AND event_type = 'delivered') = 1, 'T04: still one event';
END $$;

-- T05: completion blocked when arrived_dropoff_at is NULL
DO $$
DECLARE
  v_driver uuid := gen_random_uuid();
  v_store  uuid := gen_random_uuid();
  v_del    uuid := gen_random_uuid();
  v_res    json;
BEGIN
  INSERT INTO driver_profiles (user_id, approval_status, trial_deliveries_completed, balance, vehicle_type)
  VALUES (v_driver, 'approved', 0, 0, 'motorcycle');
  INSERT INTO deliveries (id, store_user_id, driver_user_id, pickup_address, dropoff_address,
                          status, store_total_amount, arrived_dropoff_at)
  VALUES (v_del, v_store, v_driver, 'P', 'D', 'en_route', 105, NULL);

  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', v_driver::text, 'role', 'authenticated')::text, true);

  v_res := complete_delivery_atomic(v_del);
  ASSERT (v_res->>'ok')::boolean = false, 'T05: must fail without arrival';
  ASSERT v_res->>'error_code' = 'not_arrived_at_destination', 'T05: correct error_code';
END $$;

-- T06: non-trial rider gets an earnings-review row exactly once
DO $$
DECLARE
  v_driver uuid := gen_random_uuid();
  v_store  uuid := gen_random_uuid();
  v_del    uuid := gen_random_uuid();
  v_res    json;
BEGIN
  INSERT INTO driver_profiles (user_id, approval_status, trial_deliveries_completed, balance, vehicle_type)
  VALUES (v_driver, 'approved', 25, 0, 'motorcycle');     -- post-trial
  INSERT INTO deliveries (id, store_user_id, driver_user_id, pickup_address, dropoff_address,
                          status, store_total_amount, arrived_dropoff_at)
  VALUES (v_del, v_store, v_driver, 'P', 'D', 'en_route', 80, now());

  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', v_driver::text, 'role', 'authenticated')::text, true);

  v_res := complete_delivery_atomic(v_del);
  ASSERT (v_res->>'ok')::boolean = true, 'T06: completion ok';
  ASSERT (v_res->>'is_trial')::boolean = false, 'T06: not trial';
  ASSERT (SELECT count(*) FROM rider_earnings_review WHERE delivery_id = v_del) = 1, 'T06: one review row';
END $$;

-- ── FPD-002: admin financial audit ───────────────────────────────────────────
DO $$
DECLARE
  v_admin  uuid := gen_random_uuid();
  v_rider  uuid := gen_random_uuid();
  v_res    jsonb;
BEGIN
  INSERT INTO user_roles (user_id, role) VALUES (v_admin, 'admin');
  INSERT INTO driver_profiles (user_id, approval_status, balance, vehicle_type)
  VALUES (v_rider, 'approved', 0, 'motorcycle');

  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', v_admin::text, 'role', 'authenticated')::text, true);

  -- T07: balance adjustment writes admin_financial_audit (NOT delivery_events)
  v_res := admin_adjust_rider_balance(v_rider, 50, 'manual correction', 'admin_credit', 'fpd2-idem-1');
  ASSERT (v_res->>'ok')::boolean = true, 'T07: adjust ok';
  ASSERT (SELECT count(*) FROM admin_financial_audit
          WHERE event_type = 'rider_balance_adjustment' AND idempotency_key = 'fpd2-idem-1') = 1,
    'T07: one audit row';
  ASSERT NOT EXISTS (SELECT 1 FROM delivery_events
          WHERE delivery_id IS NULL AND event_type = 'admin_balance_adjustment'),
    'T07: no NULL-delivery_id delivery_events row';

  -- T08: payout writes admin_financial_audit
  v_res := admin_payout_rider(v_rider, 20, 'weekly payout', 'fpd2-payout-1');
  ASSERT (v_res->>'ok')::boolean = true, 'T08: payout ok';
  ASSERT (SELECT count(*) FROM admin_financial_audit
          WHERE event_type = 'rider_payout' AND idempotency_key = 'fpd2-payout-1') = 1,
    'T08: one payout audit row';

  -- T09: reason is required
  v_res := admin_adjust_rider_balance(v_rider, 10, '   ', 'admin_credit', 'fpd2-idem-noreason');
  ASSERT (v_res->>'ok')::boolean = false AND v_res->>'error' = 'reason_required', 'T09: reason required';
END $$;

-- T10: audit rows are immutable (UPDATE blocked)
DO $$
DECLARE
  v_admin uuid := gen_random_uuid();
  v_rider uuid := gen_random_uuid();
  v_blocked boolean := false;
BEGIN
  INSERT INTO user_roles (user_id, role) VALUES (v_admin, 'admin');
  INSERT INTO driver_profiles (user_id, approval_status, balance, vehicle_type)
  VALUES (v_rider, 'approved', 0, 'motorcycle');
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', v_admin::text, 'role', 'authenticated')::text, true);
  PERFORM admin_adjust_rider_balance(v_rider, 5, 'immutability test', 'admin_credit', 'fpd2-immut-1');

  BEGIN
    UPDATE admin_financial_audit SET reason = 'tampered' WHERE idempotency_key = 'fpd2-immut-1';
  EXCEPTION WHEN OTHERS THEN
    v_blocked := true;
  END;
  ASSERT v_blocked, 'T10: UPDATE on admin_financial_audit must be blocked';
END $$;

ROLLBACK;
