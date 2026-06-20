-- =============================================================================
-- Migration: FPD-006 — credit refund result handling in process_paymob_payment
-- Version  : 20260621040000
-- Forward-only corrective migration.
--
-- Problem: the card-failure path PERFORMed apply_store_credit_refund (discarding
-- the result) and then UNCONDITIONALLY marked the checkout attempt 'compensated'.
-- If the refund did not actually apply (duplicate/not-found/invalid), the attempt
-- was still flagged compensated — a silent money-loss / wrong-state bug.
--
-- Fix: capture the JSON result and only mark 'compensated' when success = true;
-- otherwise mark 'requires_review' so the failed compensation is surfaced.
-- (Edge callers admin-cancel-refund / refund-delivery / checkout-delivery are
-- fixed in their own files.)
-- =============================================================================
CREATE OR REPLACE FUNCTION public.process_paymob_payment(
  p_intent_id uuid, p_transaction_id text, p_success boolean,
  p_amount_cents bigint, p_currency text DEFAULT 'EGP'::text
)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_intent    RECORD;
  v_delivery  RECORD;
  v_attempt   RECORD;
  v_stored_currency TEXT;
  v_refund    json;          -- FPD-006: capture refund outcome
  v_refund_ok boolean;
BEGIN
  SELECT * INTO v_intent FROM payment_intents WHERE id = p_intent_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'reason', 'intent_not_found');
  END IF;

  IF v_intent.status IN ('paid', 'card_saved', 'failed') THEN
    RETURN json_build_object('ok', true, 'reason', 'already_terminal', 'status', v_intent.status);
  END IF;

  IF p_transaction_id IS NOT NULL AND p_transaction_id <> '' THEN
    IF EXISTS (
      SELECT 1 FROM payment_intents
      WHERE paymob_transaction_id = p_transaction_id AND id <> p_intent_id
    ) THEN
      RETURN json_build_object('ok', false, 'reason', 'duplicate_transaction_id',
        'transaction_id', p_transaction_id);
    END IF;
  END IF;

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

    SELECT ca.id, ca.delivery_id, ca.credit_applied, ca.store_user_id, ca.status, ca.idempotency_key
    INTO   v_attempt
    FROM   checkout_attempts ca
    WHERE  ca.payment_intent_id = p_intent_id
    LIMIT  1;

    IF FOUND AND v_attempt.credit_applied > 0
       AND v_attempt.status NOT IN ('compensated', 'failed', 'requires_review') THEN
      -- apply_store_credit_refund is idempotent via its own idempotency key.
      v_refund := public.apply_store_credit_refund(
        p_delivery_id     := v_attempt.delivery_id,
        p_amount          := v_attempt.credit_applied,
        p_idempotency_key := v_attempt.idempotency_key || '-compensate',
        p_notes           := 'Card payment failed — credit returned'
      );
      -- FPD-006: only 'compensated' when the refund actually applied.
      v_refund_ok := COALESCE((v_refund->>'success')::boolean, false);

      IF v_refund_ok THEN
        UPDATE checkout_attempts SET status = 'compensated', updated_at = NOW()
        WHERE id = v_attempt.id AND status NOT IN ('compensated', 'failed', 'requires_review');
        RETURN json_build_object('ok', true, 'reason', 'marked_failed_compensated');
      ELSE
        UPDATE checkout_attempts SET status = 'requires_review', updated_at = NOW()
        WHERE id = v_attempt.id AND status NOT IN ('compensated', 'failed', 'requires_review');
        RETURN json_build_object('ok', true, 'reason', 'compensation_requires_review',
          'refund_error', v_refund->>'error');
      END IF;
    ELSIF FOUND AND v_attempt.status NOT IN ('compensated', 'failed', 'requires_review') THEN
      UPDATE checkout_attempts SET status = 'failed', updated_at = NOW()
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
$function$;
