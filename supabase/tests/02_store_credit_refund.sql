-- =============================================================================
-- Test suite 02: apply_store_credit_refund idempotency and authorization
-- =============================================================================
BEGIN;
SET LOCAL session_replication_role = 'replica'; -- bypass FK checks for test fixtures

-- Create test fixtures inside this transaction (rolled back at end).
DO $$
DECLARE
  v_store_id   uuid := gen_random_uuid();
  v_delivery_id uuid := gen_random_uuid();
BEGIN
  -- Minimal store_profiles row (bypassing auth.users FK via service_role context)
  INSERT INTO public.store_profiles (user_id, store_name, store_credit, store_id)
  VALUES (v_store_id, 'Test Store', 100, 'TST-001')
  ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO public.deliveries (id, store_user_id, pickup_address, dropoff_address, status)
  VALUES (v_delivery_id, v_store_id, 'Pickup', 'Dropoff', 'cancelled')
  ON CONFLICT DO NOTHING;

  -- T01: successful refund
  DECLARE v_result jsonb;
  BEGIN
    v_result := public.apply_store_credit_refund(v_delivery_id, 25, 'test-refund-001', 'Test refund');
    ASSERT (v_result->>'success')::boolean = true,    'T01: refund should succeed';
    ASSERT (v_result->>'balance_after')::numeric = 125, 'T01: balance should be 100 + 25 = 125';
    ASSERT EXISTS (SELECT 1 FROM public.store_credit_ledger WHERE idempotency_key = 'test-refund-001'), 'T01: ledger row must exist';
  END;

  -- T02: duplicate refund (idempotent — same key returns error, no second row)
  DECLARE v_result2 jsonb;
  BEGIN
    v_result2 := public.apply_store_credit_refund(v_delivery_id, 25, 'test-refund-001', 'Duplicate');
    ASSERT v_result2->>'error' IS NOT NULL, 'T02: duplicate must return error';
    ASSERT (SELECT COUNT(*) FROM public.store_credit_ledger WHERE idempotency_key = 'test-refund-001') = 1, 'T02: no second ledger row';
  END;

  -- T03: negative amount rejected
  DECLARE v_result3 jsonb;
  BEGIN
    v_result3 := public.apply_store_credit_refund(v_delivery_id, -10, 'test-refund-neg', NULL);
    ASSERT v_result3->>'error' IS NOT NULL, 'T03: negative amount must be rejected';
  END;

  -- T04: credit_offset transaction_type accepted (constraint fix verification)
  INSERT INTO public.store_credit_ledger (
    store_user_id, store_id, transaction_type,
    amount, balance_before, balance_after,
    related_delivery_id, idempotency_key
  ) VALUES (
    v_store_id, 'TST-001', 'credit_offset',
    -10, 125, 115,
    v_delivery_id, 'test-credit-offset-001'
  );
  ASSERT EXISTS (SELECT 1 FROM public.store_credit_ledger WHERE idempotency_key = 'test-credit-offset-001'),
    'T04: credit_offset constraint must be satisfied';

END $$;

ROLLBACK;

-- T05: unauthorized call blocked (must be run outside the transaction with a non-service_role user)
-- Cannot execute fully in this file since we're in service_role context.
-- Manually verify: SET ROLE authenticated; SELECT apply_store_credit_refund(...);
-- Expected result: ERROR: permission denied for function apply_store_credit_refund
