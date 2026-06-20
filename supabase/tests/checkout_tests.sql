-- =============================================================================
-- TW-005/006 checkout — SQL integration tests (run later in a disposable DB)
-- Requires migrations through 20260620190000. All changes rolled back.
-- =============================================================================
BEGIN;
SET LOCAL session_replication_role = 'replica'; -- bypass FK checks for test fixtures

DO $$
BEGIN
  ASSERT EXISTS (SELECT 1 FROM information_schema.tables
    WHERE table_name='checkout_attempts'), 'checkout_attempts missing';
  ASSERT EXISTS (SELECT 1 FROM pg_indexes
    WHERE tablename='checkout_attempts' AND indexname='uq_checkout_attempts_idem'),
    'unique idempotency index missing';
  ASSERT EXISTS (SELECT 1 FROM pg_proc WHERE proname='begin_checkout'), 'begin_checkout missing';
  ASSERT EXISTS (SELECT 1 FROM pg_proc WHERE proname='finalize_checkout_attempt'),
    'finalize_checkout_attempt missing';
END $$;

-- One idempotency key -> at most one attempt row (duplicate begin returns same row).
DO $$
DECLARE
  v_store UUID := gen_random_uuid();
  v_quote UUID := gen_random_uuid();
  r1 JSON; r2 JSON; v_count INT;
BEGIN
  -- begin_checkout is SECURITY DEFINER; call directly (no FK on quote_id).
  r1 := begin_checkout('test-key-xyz', v_store, v_quote);
  r2 := begin_checkout('test-key-xyz', v_store, v_quote);
  ASSERT (r1->>'attempt_id') = (r2->>'attempt_id'), 'duplicate key created two attempts';

  SELECT COUNT(*) INTO v_count FROM checkout_attempts WHERE idempotency_key='test-key-xyz';
  ASSERT v_count = 1, 'expected exactly one attempt row';
END $$;

SELECT 'checkout_tests: structural + idempotency assertions passed' AS result;
ROLLBACK;
