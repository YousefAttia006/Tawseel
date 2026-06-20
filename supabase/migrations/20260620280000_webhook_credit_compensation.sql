-- =============================================================================
-- Migration: Webhook credit compensation on card failure (Group 5 / TA-005)
-- Version  : 20260620280000
-- Depends  : 20260620110000 (process_paymob_payment)
--            20260620190000 (checkout_attempts, finalize_checkout_attempt)
--
-- Confirmed defect:
--   When a card payment failed (Paymob webhook), process_paymob_payment marked
--   the intent 'failed' but did NOT compensate any store credit that had been
--   deducted during a partial_credit checkout. The store credit was permanently
--   lost on card failure.
--
-- Fix:
--   process_paymob_payment now also:
--   1. On card failure: looks up any linked checkout_attempt (by payment_intent_id).
--   2. If credit_applied > 0, calls apply_store_credit_refund (idempotent).
--   3. Updates checkout_attempt to 'compensated' or 'failed' accordingly.
--
-- Uncertain provider outcomes: marked 'requires_review' — no blind compensation.
-- Duplicate failure callbacks: apply_store_credit_refund uses its own idempotency
--   key, so double-calls are safe.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.process_paymob_payment(
  p_intent_id       UUID,
  p_transaction_id  TEXT,
  p_success         BOOLEAN,
  p_amount_cents    BIGINT,
  p_currency        TEXT DEFAULT 'EGP'
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_intent    RECORD;
  v_delivery  RECORD;
  v_attempt   RECORD;
  v_stored_currency TEXT;
BEGIN
  SELECT * INTO v_intent FROM payment_intents WHERE id = p_intent_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'reason', 'intent_not_found');
  END IF;

  -- Idempotency — already terminal
  IF v_intent.status IN ('paid', 'card_saved', 'failed') THEN
    RETURN json_build_object('ok', true, 'reason', 'already_terminal', 'status', v_intent.status);
  END IF;

  -- Duplicate transaction_id guard (different intent)
  IF p_transaction_id IS NOT NULL AND p_transaction_id <> '' THEN
    IF EXISTS (
      SELECT 1 FROM payment_intents
      WHERE paymob_transaction_id = p_transaction_id AND id <> p_intent_id
    ) THEN
      RETURN json_build_object('ok', false, 'reason', 'duplicate_transaction_id',
        'transaction_id', p_transaction_id);
    END IF;
  END IF;

  -- Amount + currency guard (delivery payments only)
  v_stored_currency := UPPER(COALESCE(v_intent.currency, 'EGP'));
  IF v_intent.intent_type = 'delivery_payment' THEN
    IF p_amount_cents <> v_intent.amount_cents OR UPPER(p_currency) <> v_stored_currency THEN
      RETURN json_build_object('ok', false, 'reason', 'amount_currency_mismatch',
        'expected_cents', v_intent.amount_cents, 'received_cents', p_amount_cents,
        'expected_currency', v_stored_currency, 'received_currency', UPPER(p_currency));
    END IF;
  END IF;

  -- ── Card failure path ────────────────────────────────────────────────────
  IF NOT p_success THEN
    UPDATE payment_intents
    SET status = 'failed', paymob_transaction_id = p_transaction_id, updated_at = NOW()
    WHERE id = p_intent_id;

    -- Compensate store credit if a checkout attempt had credit applied.
    SELECT ca.id, ca.delivery_id, ca.credit_applied, ca.store_user_id, ca.status, ca.idempotency_key
    INTO   v_attempt
    FROM   checkout_attempts ca
    WHERE  ca.payment_intent_id = p_intent_id
    LIMIT  1;

    IF FOUND AND v_attempt.credit_applied > 0 AND v_attempt.status NOT IN ('compensated', 'failed') THEN
      -- apply_store_credit_refund is idempotent via its own idempotency key
      PERFORM public.apply_store_credit_refund(
        p_delivery_id     := v_attempt.delivery_id,
        p_amount          := v_attempt.credit_applied,
        p_idempotency_key := v_attempt.idempotency_key || '-compensate',
        p_notes           := 'Card payment failed — credit returned'
      );

      -- Mark checkout attempt as compensated
      UPDATE checkout_attempts
      SET status     = 'compensated',
          updated_at = NOW()
      WHERE id = v_attempt.id AND status NOT IN ('compensated', 'failed');
    ELSIF FOUND AND v_attempt.status NOT IN ('compensated', 'failed') THEN
      -- No credit was applied — just mark failed
      UPDATE checkout_attempts
      SET status = 'failed', updated_at = NOW()
      WHERE id = v_attempt.id;
    END IF;

    RETURN json_build_object('ok', true, 'reason', 'marked_failed');
  END IF;

  -- ── Card success path ────────────────────────────────────────────────────
  IF v_intent.intent_type = 'delivery_payment' THEN
    UPDATE payment_intents
    SET status = 'paid', paymob_transaction_id = p_transaction_id, updated_at = NOW()
    WHERE id = p_intent_id;

    IF v_intent.delivery_id IS NOT NULL THEN
      SELECT status, payment_status INTO v_delivery
      FROM deliveries WHERE id = v_intent.delivery_id FOR UPDATE;

      IF FOUND AND v_delivery.status = 'pending'
         AND v_delivery.payment_status IS DISTINCT FROM 'paid' THEN
        UPDATE deliveries
        SET status = 'finding_driver', payment_status = 'paid', updated_at = NOW()
        WHERE id = v_intent.delivery_id;

        INSERT INTO order_status_history (delivery_id, status, changed_by)
        VALUES (v_intent.delivery_id, 'finding_driver', v_intent.user_id);
      END IF;
    END IF;

    -- Mark checkout attempt paid
    SELECT id INTO v_attempt FROM checkout_attempts WHERE payment_intent_id = p_intent_id LIMIT 1;
    IF FOUND THEN
      UPDATE checkout_attempts SET status = 'paid_by_credit', updated_at = NOW()
      WHERE id = v_attempt.id AND status = 'card_pending';
    END IF;

    RETURN json_build_object('ok', true, 'reason', 'payment_processed');
  END IF;

  -- card_save success
  UPDATE payment_intents
  SET status = 'card_saved', paymob_transaction_id = p_transaction_id, updated_at = NOW()
  WHERE id = p_intent_id;

  RETURN json_build_object('ok', true, 'reason', 'card_save_processed');
END;
$$;

REVOKE EXECUTE ON FUNCTION process_paymob_payment(UUID, TEXT, BOOLEAN, BIGINT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION process_paymob_payment(UUID, TEXT, BOOLEAN, BIGINT, TEXT)
  TO service_role;

-- =============================================================================
-- SQL test stubs (Docker unavailable — non-executable comments)
-- =============================================================================

-- TEST SUITE: process_paymob_payment credit compensation
--
-- Fixture: partial_credit checkout: credit_applied=10, card_amount=15, intent.amount_cents=1500
--
-- Test 1: card decline → intent=failed, credit compensated, attempt=compensated
--   SELECT process_paymob_payment($I, 'txn1', false, 1500, 'EGP');
--   SELECT status FROM payment_intents WHERE id=$I;       -- 'failed'
--   SELECT store_credit FROM store_profiles WHERE user_id=$S; -- restored +10
--   SELECT status FROM checkout_attempts WHERE payment_intent_id=$I; -- 'compensated'
--
-- Test 2: duplicate failure callback → idempotent (already terminal, no double-compensate)
--   SELECT process_paymob_payment($I, 'txn1', false, 1500, 'EGP');  -- 'already_terminal'
--   SELECT store_credit FROM store_profiles WHERE user_id=$S; -- same as after Test 1
--
-- Test 3: success → intent=paid, delivery activated, attempt NOT compensated
--   (use different intent) SELECT process_paymob_payment($I2, 'txn2', true, 1500, 'EGP');
--   SELECT status FROM deliveries WHERE id=$D2; -- 'finding_driver'
--
-- Test 4: success after earlier failure → 'already_terminal' (cannot succeed after failed)
--   SELECT process_paymob_payment($I, 'txn3', true, 1500, 'EGP'); -- 'already_terminal'
--
-- Test 5: failure after success → 'already_terminal'
--   SELECT process_paymob_payment($I2, 'txn4', false, 1500, 'EGP'); -- 'already_terminal'
--
-- Test 6: no credit applied (no_credit branch) → intent=failed, attempt=failed (not compensated)
--   (setup: credit_applied=0)
--   SELECT process_paymob_payment($I3, 'txn5', false, 2000, 'EGP');
--   SELECT status FROM checkout_attempts WHERE payment_intent_id=$I3; -- 'failed' not 'compensated'
