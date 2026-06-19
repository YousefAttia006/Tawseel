-- =============================================================================
-- TW-008: Admin cancel-and-refund atomic RPC
-- Cancels a delivery and initiates refund in a single atomic DB operation.
-- The actual Paymob refund call happens in the Edge Function; this RPC handles
-- the DB-side state transitions atomically.
-- =============================================================================

-- =============================================================================
-- admin_cancel_delivery(delivery_id, refund_mode, reason)
-- =============================================================================
-- Admin-only. Atomically:
--   1. Validates state (cannot cancel delivered/already-cancelled)
--   2. Cancels delivery (sets status=cancelled, records history)
--   3. Claims the payment_intent refund slot (refund_status: null → processing)
--      if payment was completed
--   4. Returns intent + amount info for Edge Function to call Paymob
--
-- refund_mode: 'refund' | 'credit' | 'none'
-- Returns structured JSON the Edge Function uses to proceed.

CREATE OR REPLACE FUNCTION public.admin_cancel_delivery(
  p_delivery_id  UUID,
  p_refund_mode  TEXT DEFAULT 'refund',   -- 'refund' | 'credit' | 'none'
  p_reason       TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_admin_id  UUID;
  v_delivery  RECORD;
  v_intent    RECORD;
  v_attempt   JSONB;
BEGIN
  v_admin_id := auth.uid();
  IF NOT EXISTS (
    SELECT 1 FROM user_roles WHERE user_id = v_admin_id AND role = 'admin'
  ) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'admin_only');
  END IF;

  IF p_reason IS NULL OR trim(p_reason) = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reason_required');
  END IF;

  IF p_refund_mode NOT IN ('refund', 'credit', 'none') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_refund_mode');
  END IF;

  -- Lock delivery row to prevent concurrent cancellations
  SELECT id, status, store_user_id, driver_user_id
  INTO v_delivery
  FROM deliveries
  WHERE id = p_delivery_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'delivery_not_found');
  END IF;

  IF v_delivery.status = 'delivered' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'already_delivered');
  END IF;

  IF v_delivery.status = 'cancelled' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'already_cancelled',
      'note', 'Delivery was already cancelled; check payment_intents for refund status.');
  END IF;

  -- Cancel delivery
  UPDATE deliveries
  SET status = 'cancelled', cancelled_at = NOW()
  WHERE id = p_delivery_id;

  -- Audit trail
  INSERT INTO delivery_events (delivery_id, event_type, actor_user_id, metadata)
  VALUES (
    p_delivery_id,
    'admin_cancelled',
    v_admin_id,
    jsonb_build_object('reason', p_reason, 'refund_mode', p_refund_mode)
  );

  INSERT INTO order_status_history (delivery_id, status, changed_by)
  VALUES (p_delivery_id, 'cancelled', v_admin_id);

  -- Check for a paid payment intent to refund
  SELECT id, amount_cents, paymob_transaction_id, refund_status
  INTO v_intent
  FROM payment_intents
  WHERE delivery_id = p_delivery_id
    AND intent_type = 'delivery_payment'
    AND status = 'paid'
  LIMIT 1;

  IF NOT FOUND OR p_refund_mode = 'none' THEN
    RETURN jsonb_build_object(
      'ok', true,
      'cancelled', true,
      'has_charge', false,
      'refund_needed', false
    );
  END IF;

  -- Claim refund slot on payment_intent (null → processing)
  UPDATE payment_intents
  SET refund_status = 'processing'
  WHERE id = v_intent.id
    AND refund_status IS NULL;

  IF NOT FOUND THEN
    -- Another process already claimed the refund slot
    RETURN jsonb_build_object(
      'ok', true,
      'cancelled', true,
      'has_charge', true,
      'refund_needed', false,
      'note', 'refund_already_in_progress',
      'intent_id', v_intent.id
    );
  END IF;

  -- Return intent details so Edge Function can call Paymob / apply credit
  RETURN jsonb_build_object(
    'ok', true,
    'cancelled', true,
    'has_charge', true,
    'refund_needed', true,
    'intent_id', v_intent.id,
    'amount_cents', v_intent.amount_cents,
    'amount_egp', (v_intent.amount_cents::NUMERIC / 100),
    'paymob_transaction_id', v_intent.paymob_transaction_id,
    'refund_mode', p_refund_mode,
    'store_user_id', v_delivery.store_user_id
  );
END;
$$;

-- =============================================================================
-- admin_complete_cancel_refund(delivery_id, intent_id, refund_status, error)
-- =============================================================================
-- Called by Edge Function after Paymob refund / store credit applied.
-- Finalizes the payment_intent refund_status and appends the outcome event.

CREATE OR REPLACE FUNCTION public.admin_complete_cancel_refund(
  p_delivery_id    UUID,
  p_intent_id      UUID,
  p_refund_status  TEXT,           -- 'refunded' | 'credited' | 'failed' | 'requires_review'
  p_error_message  TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_admin_id UUID;
BEGIN
  v_admin_id := auth.uid();
  IF NOT EXISTS (
    SELECT 1 FROM user_roles WHERE user_id = v_admin_id AND role = 'admin'
  ) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'admin_only');
  END IF;

  IF p_refund_status NOT IN ('refunded', 'credited', 'failed', 'requires_review') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_refund_status');
  END IF;

  UPDATE payment_intents
  SET
    refund_status = p_refund_status,
    refunded_at   = CASE WHEN p_refund_status IN ('refunded', 'credited') THEN NOW() ELSE NULL END
  WHERE id = p_intent_id
    AND refund_status = 'processing';

  INSERT INTO delivery_events (delivery_id, event_type, actor_user_id, metadata)
  VALUES (
    p_delivery_id,
    'admin_refund_outcome',
    v_admin_id,
    jsonb_build_object(
      'intent_id', p_intent_id,
      'refund_status', p_refund_status,
      'error', p_error_message
    )
  );

  RETURN jsonb_build_object('ok', true, 'refund_status', p_refund_status);
END;
$$;
