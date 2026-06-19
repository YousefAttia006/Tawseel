-- =============================================================================
-- TW-008 Admin cancel/refund — SQL integration tests (run later in disposable DB)
-- Requires migrations through 20260620160000. All changes rolled back.
-- =============================================================================
BEGIN;

DO $$
BEGIN
  ASSERT EXISTS (SELECT 1 FROM pg_proc WHERE proname='admin_cancel_delivery'),
    'admin_cancel_delivery missing';
  ASSERT EXISTS (SELECT 1 FROM pg_proc WHERE proname='admin_complete_cancel_refund'),
    'admin_complete_cancel_refund missing';
END $$;

-- admin_cancel_delivery enforces admin, reason, locking, state validation, and
-- server-side amount determination (never trusts a client amount).
DO $$
DECLARE src TEXT;
BEGIN
  SELECT prosrc INTO src FROM pg_proc WHERE proname='admin_cancel_delivery';
  ASSERT src LIKE '%admin_only%',        'must enforce admin role';
  ASSERT src LIKE '%reason_required%',   'must require a reason';
  ASSERT src LIKE '%FOR UPDATE%',        'must lock delivery';
  ASSERT src LIKE '%already_delivered%', 'must reject delivered orders';
  ASSERT src LIKE '%amount_cents%',      'amount derived server-side from intent';
  -- there is no p_amount parameter (client cannot supply the refundable amount)
  ASSERT position('p_amount' in pg_get_function_arguments(
           (SELECT oid FROM pg_proc WHERE proname='admin_cancel_delivery' LIMIT 1))) = 0,
    'admin_cancel_delivery must NOT accept a client amount';

  SELECT prosrc INTO src FROM pg_proc WHERE proname='admin_complete_cancel_refund';
  ASSERT src LIKE '%requires_review%', 'must support requires_review status';
  ASSERT src LIKE '%refunded%',        'must support refunded status';
END $$;

SELECT 'admin_cancel_refund_tests: structural assertions passed' AS result;
ROLLBACK;
