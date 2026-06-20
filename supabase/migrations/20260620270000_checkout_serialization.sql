-- =============================================================================
-- Migration: Checkout concurrency serialization (Group 4 / TA-004)
-- Version  : 20260620270000
-- Depends  : 20260620190000 (checkout_attempts, begin_checkout)
--
-- Confirmed defect:
--   Two concurrent requests with the same idempotency_key both received
--   is_new=true from begin_checkout (delivery_id NULL, status='started')
--   and both proceeded to INSERT a delivery, creating duplicates.
--
-- Fix: add create_delivery_for_checkout RPC that serializes concurrent callers
--   using FOR UPDATE on the checkout_attempts row.
--   * First caller: finds delivery_id IS NULL → creates delivery → binds it.
--   * Second concurrent caller: blocked by FOR UPDATE until first commits.
--     Then finds delivery_id IS NOT NULL → returns existing delivery.
--   The Edge Function must call this instead of inserting deliveries directly.
--
-- The checkout_attempts.status also gains 'requires_review' as a terminal state.
-- =============================================================================

ALTER TABLE public.checkout_attempts
  DROP CONSTRAINT IF EXISTS checkout_attempts_status_check;

ALTER TABLE public.checkout_attempts
  ADD CONSTRAINT checkout_attempts_status_check
  CHECK (status IN (
    'started', 'card_pending', 'paid_by_credit',
    'failed', 'compensated', 'requires_review'
  ));

-- =============================================================================
-- create_delivery_for_checkout
-- Called by the checkout-delivery Edge Function instead of direct INSERT.
-- Serializes concurrent callers: only one delivery per attempt is created.
-- =============================================================================
CREATE OR REPLACE FUNCTION public.create_delivery_for_checkout(
  p_attempt_id     UUID,
  p_store_user_id  UUID,
  p_quote_id       UUID,
  -- delivery fields (all validated server-side)
  p_pickup_address  TEXT,
  p_pickup_lat      DOUBLE PRECISION,
  p_pickup_lng      DOUBLE PRECISION,
  p_dropoff_address TEXT,
  p_dropoff_lat     DOUBLE PRECISION,
  p_dropoff_lng     DOUBLE PRECISION,
  p_customer_phone  TEXT DEFAULT NULL,
  p_notes           TEXT DEFAULT NULL,
  p_cash_amount     NUMERIC DEFAULT 0
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_attempt  RECORD;
  v_delivery RECORD;
BEGIN
  -- ── Lock the checkout attempt row — serializes concurrent requests ────────
  -- Concurrent callers block here; only one proceeds at a time per attempt.
  SELECT id, store_user_id, delivery_id, status
  INTO   v_attempt
  FROM   checkout_attempts
  WHERE  id = p_attempt_id
  FOR    UPDATE;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'reason', 'attempt_not_found');
  END IF;

  -- Verify the calling Store owns this attempt
  IF v_attempt.store_user_id <> p_store_user_id THEN
    RETURN json_build_object('ok', false, 'reason', 'not_authorized');
  END IF;

  -- ── Idempotency: delivery already created ────────────────────────────────
  -- This path is taken by the second (and any later) concurrent caller,
  -- or on retry after a prior successful run.
  IF v_attempt.delivery_id IS NOT NULL THEN
    SELECT id, store_total_amount, payout_amount, payment_status, status
    INTO   v_delivery
    FROM   deliveries
    WHERE  id = v_attempt.delivery_id;

    RETURN json_build_object(
      'ok',          true,
      'is_new',      false,
      'delivery_id', v_attempt.delivery_id,
      'store_total', COALESCE(v_delivery.store_total_amount, v_delivery.payout_amount)
    );
  END IF;

  -- ── Terminal state guard ─────────────────────────────────────────────────
  IF v_attempt.status IN ('paid_by_credit', 'card_pending', 'failed', 'compensated', 'requires_review') THEN
    RETURN json_build_object('ok', false, 'reason', 'attempt_terminal',
      'status', v_attempt.status);
  END IF;

  -- ── Create delivery bound to quote ───────────────────────────────────────
  -- The quote-binding trigger sets store_total_amount + payout_amount.
  INSERT INTO public.deliveries (
    store_user_id, pickup_address, pickup_lat, pickup_lng,
    dropoff_address, dropoff_lat, dropoff_lng,
    customer_phone, notes, vehicle_type, cash_amount,
    status, dispatch_mode, payment_status, quote_id
  )
  VALUES (
    p_store_user_id,
    p_pickup_address, p_pickup_lat, p_pickup_lng,
    p_dropoff_address, p_dropoff_lat, p_dropoff_lng,
    p_customer_phone, p_notes, 'motorcycle', COALESCE(p_cash_amount, 0),
    'pending', 'standard', 'unpaid', p_quote_id
  )
  RETURNING id, store_total_amount, payout_amount INTO v_delivery;

  -- ── Bind delivery to checkout attempt atomically ─────────────────────────
  UPDATE checkout_attempts
  SET delivery_id = v_delivery.id,
      updated_at  = NOW()
  WHERE id = p_attempt_id;

  RETURN json_build_object(
    'ok',          true,
    'is_new',      true,
    'delivery_id', v_delivery.id,
    'store_total', COALESCE(v_delivery.store_total_amount, v_delivery.payout_amount)
  );
END;
$$;

-- Only service_role (Edge Functions) may call this; clients never create deliveries.
REVOKE EXECUTE ON FUNCTION public.create_delivery_for_checkout(
  UUID, UUID, UUID, TEXT, DOUBLE PRECISION, DOUBLE PRECISION,
  TEXT, DOUBLE PRECISION, DOUBLE PRECISION, TEXT, TEXT, NUMERIC
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_delivery_for_checkout(
  UUID, UUID, UUID, TEXT, DOUBLE PRECISION, DOUBLE PRECISION,
  TEXT, DOUBLE PRECISION, DOUBLE PRECISION, TEXT, TEXT, NUMERIC
) TO service_role;

-- =============================================================================
-- SQL test stubs (Docker unavailable — non-executable comments)
-- =============================================================================

-- TEST SUITE: create_delivery_for_checkout concurrency
--
-- Test 1: first caller creates delivery
--   SELECT create_delivery_for_checkout($A, $S, $Q, ...); -- is_new=true, delivery_id set
--   SELECT delivery_id FROM checkout_attempts WHERE id=$A; -- same delivery_id
--
-- Test 2: second concurrent caller (same attempt, FOR UPDATE blocks)
--   → blocks until first commits, then finds delivery_id IS NOT NULL → is_new=false
--   SELECT create_delivery_for_checkout($A, $S, $Q, ...); -- is_new=false, same delivery_id
--   SELECT COUNT(*) FROM deliveries WHERE quote_id=$Q; -- expected: 1 (not 2)
--
-- Test 3: wrong store_user_id → 'not_authorized'
--   SELECT create_delivery_for_checkout($A, $OTHER_STORE, $Q, ...); -- 'not_authorized'
--
-- Test 4: terminal attempt status → 'attempt_terminal'
--   UPDATE checkout_attempts SET status='paid_by_credit' WHERE id=$A;
--   SELECT create_delivery_for_checkout($A, $S, $Q, ...); -- 'attempt_terminal'
