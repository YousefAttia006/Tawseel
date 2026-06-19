-- Migration: Atomic Paymob webhook processor
-- process_paymob_payment(p_intent_id, p_transaction_id, p_success, p_amount_cents, p_currency)
-- Wraps all payment_intents + deliveries updates in one atomic transaction.
-- Called by the paymob-webhook Edge Function AFTER HMAC verification.
--
-- The Edge Function retains responsibility for:
--   - HMAC signature verification (cannot be done in SQL)
--   - TOKEN callback (card saving) — still handled in TS
--   - Looking up intent by paymob_order_id / merchant_order_id
-- This function handles the state transition once the intent is resolved.
--
-- MANUAL APPLY REQUIRED.

CREATE OR REPLACE FUNCTION process_paymob_payment(
  p_intent_id       UUID,
  p_transaction_id  TEXT,
  p_success         BOOLEAN,
  p_amount_cents    BIGINT,
  p_currency        TEXT  DEFAULT 'EGP'
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_intent    RECORD;
  v_delivery  RECORD;
  v_stored_currency TEXT;
BEGIN
  -- Lock the intent row for the duration of this transaction
  SELECT *
  INTO   v_intent
  FROM   payment_intents
  WHERE  id = p_intent_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'reason', 'intent_not_found');
  END IF;

  -- Idempotency — already terminal
  IF v_intent.status IN ('paid', 'card_saved', 'failed') THEN
    RETURN json_build_object('ok', true, 'reason', 'already_terminal', 'status', v_intent.status);
  END IF;

  -- Amount + currency guard (delivery payments only)
  v_stored_currency := UPPER(COALESCE(v_intent.currency, 'EGP'));
  IF v_intent.intent_type = 'delivery_payment' THEN
    IF p_amount_cents <> v_intent.amount_cents OR UPPER(p_currency) <> v_stored_currency THEN
      RETURN json_build_object(
        'ok',    false,
        'reason', 'amount_currency_mismatch',
        'expected_cents', v_intent.amount_cents,
        'received_cents', p_amount_cents,
        'expected_currency', v_stored_currency,
        'received_currency', UPPER(p_currency)
      );
    END IF;
  END IF;

  -- Failed payment
  IF NOT p_success THEN
    UPDATE payment_intents
    SET    status = 'failed',
           paymob_transaction_id = p_transaction_id,
           updated_at = NOW()
    WHERE  id = p_intent_id;

    RETURN json_build_object('ok', true, 'reason', 'marked_failed');
  END IF;

  -- Successful delivery payment
  IF v_intent.intent_type = 'delivery_payment' THEN
    UPDATE payment_intents
    SET    status = 'paid',
           paymob_transaction_id = p_transaction_id,
           updated_at = NOW()
    WHERE  id = p_intent_id;

    -- Activate delivery only if still pending and not yet paid
    IF v_intent.delivery_id IS NOT NULL THEN
      SELECT status, payment_status
      INTO   v_delivery
      FROM   deliveries
      WHERE  id = v_intent.delivery_id
      FOR UPDATE;

      IF FOUND AND v_delivery.status = 'pending' AND v_delivery.payment_status IS DISTINCT FROM 'paid' THEN
        UPDATE deliveries
        SET    status         = 'finding_driver',
               payment_status = 'paid',
               updated_at     = NOW()
        WHERE  id = v_intent.delivery_id;

        INSERT INTO order_status_history (delivery_id, status, changed_by)
        VALUES (v_intent.delivery_id, 'finding_driver', v_intent.user_id);
      END IF;
    END IF;

    RETURN json_build_object('ok', true, 'reason', 'payment_processed');
  END IF;

  -- card_save success (no token in this path — token handled by TOKEN callback in TS)
  UPDATE payment_intents
  SET    status = 'card_saved',
         paymob_transaction_id = p_transaction_id,
         updated_at = NOW()
  WHERE  id = p_intent_id;

  RETURN json_build_object('ok', true, 'reason', 'card_save_processed');
END;
$$;

-- Only Edge Functions (service role) should call this — not client-authenticated users
REVOKE EXECUTE ON FUNCTION process_paymob_payment(UUID, TEXT, BOOLEAN, BIGINT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION process_paymob_payment(UUID, TEXT, BOOLEAN, BIGINT, TEXT) TO service_role;

COMMENT ON FUNCTION process_paymob_payment(UUID, TEXT, BOOLEAN, BIGINT, TEXT) IS
  'Atomically processes a Paymob payment webhook. Locks intent row, validates amount/currency, updates payment status and activates delivery in one transaction. Called by paymob-webhook Edge Function after HMAC verification.';
