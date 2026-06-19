-- =============================================================================
-- Migration: Hardened complete_delivery_atomic + canonical financial fields
-- Version  : 20260620110000
-- Status   : MANUAL APPLY REQUIRED
-- Depends  : 20260620020000 (protect_delivery_pricing_columns),
--            20260619010000 (rider_earnings_review),
--            20260620040000/90000 (delivery_quotes, payout_amount from quote)
-- =============================================================================
--
-- Replaces the remote comment-stub complete_delivery_atomic with a fully
-- defined local version that:
--   1. Authenticates the Rider
--   2. Verifies Rider role and approval
--   3. Verifies Rider is assigned to this delivery
--   4. Locks the delivery row (FOR UPDATE)
--   5. Verifies delivery is in en_route state
--   6. Prevents duplicate completion (UNIQUE constraint on earning ledger)
--   7. Reads the immutable pricing snapshot (payout_amount = store_total_amount)
--   8. Derives rider_earning = payout_amount - platform_fee (5 EGP)
--   9. Determines available vs under-review based on Rider trial status
--  10. Inserts one immutable earning ledger entry (idempotent via unique key)
--  11. Updates Rider counters and resets operational state atomically
--  12. Marks delivery delivered + sets delivered_at
--  13. Commits once
--
-- The mobile client must:
--   - Invoke this RPC
--   - Refresh driver_profiles and wallet state from DB after success
--   - NOT calculate commission, balance, or ledger entries client-side
-- =============================================================================

-- ─── 1. Canonical financial constants ────────────────────────────────────────
-- Platform fee is a constant taken FROM store_total; it is not added on top.
-- rider_earning = payout_amount - 5 (EGP)

-- ─── 2. Ensure unique earning per delivery ────────────────────────────────────
-- Prevents a completed delivery from generating two Rider earnings.
ALTER TABLE public.driver_balance_transactions
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_driver_balance_transactions_idem
  ON public.driver_balance_transactions (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- ─── 3. complete_delivery_atomic ─────────────────────────────────────────────

CREATE OR REPLACE FUNCTION complete_delivery_atomic(
  p_delivery_id UUID
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id     UUID := auth.uid();
  v_driver        RECORD;
  v_delivery      RECORD;
  v_platform_fee  NUMERIC := 5;
  v_rider_earning NUMERIC;
  v_is_trial      BOOLEAN;
  v_review_status TEXT;
  v_idem_key      TEXT;
BEGIN
  -- ── Auth ──────────────────────────────────────────────────────────────────
  IF v_caller_id IS NULL THEN
    RETURN json_build_object('ok', false, 'error_code', 'not_authenticated',
      'error_ar', 'يجب تسجيل الدخول');
  END IF;

  -- ── Load Rider profile ────────────────────────────────────────────────────
  SELECT dp.approval_status,
         dp.trial_deliveries_completed,
         dp.total_deliveries,
         dp.balance,
         dp.is_online,
         dp.driver_status
  INTO   v_driver
  FROM   driver_profiles dp
  WHERE  dp.user_id = v_caller_id
  FOR    UPDATE;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'error_code', 'not_a_rider',
      'error_ar', 'لم يتم العثور على ملف المندوب');
  END IF;

  IF v_driver.approval_status <> 'approved' THEN
    RETURN json_build_object('ok', false, 'error_code', 'not_approved',
      'error_ar', 'لم تتم الموافقة على حسابك بعد');
  END IF;

  -- ── Lock delivery ─────────────────────────────────────────────────────────
  SELECT d.id,
         d.driver_user_id,
         d.status,
         d.payout_amount,
         d.store_user_id,
         d.delivered_at
  INTO   v_delivery
  FROM   deliveries d
  WHERE  d.id = p_delivery_id
  FOR    UPDATE;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'error_code', 'not_found',
      'error_ar', 'الطلب غير موجود');
  END IF;

  -- ── Verify assignment ─────────────────────────────────────────────────────
  IF v_delivery.driver_user_id IS DISTINCT FROM v_caller_id THEN
    RETURN json_build_object('ok', false, 'error_code', 'not_assigned',
      'error_ar', 'لم يتم تعيينك لهذا الطلب');
  END IF;

  -- ── Idempotency: already delivered ───────────────────────────────────────
  IF v_delivery.status = 'delivered' THEN
    RETURN json_build_object('ok', true, 'reason', 'already_delivered',
      'delivered_at', v_delivery.delivered_at);
  END IF;

  -- ── State guard ───────────────────────────────────────────────────────────
  IF v_delivery.status <> 'en_route' THEN
    RETURN json_build_object('ok', false, 'error_code', 'wrong_state',
      'current_status', v_delivery.status,
      'error_ar', 'يجب أن يكون الطلب في حالة "في الطريق" لإتمام التسليم');
  END IF;

  -- ── Read immutable pricing snapshot ──────────────────────────────────────
  -- payout_amount = store_total_amount (set by trigger from quote snapshot, locked)
  -- rider_earning = payout_amount - platform_fee
  IF v_delivery.payout_amount IS NULL OR v_delivery.payout_amount <= 0 THEN
    RETURN json_build_object('ok', false, 'error_code', 'no_pricing_snapshot',
      'error_ar', 'لا توجد بيانات تسعير للطلب');
  END IF;

  -- Reject if store_total < platform_fee (misconfigured zone)
  IF v_delivery.payout_amount < v_platform_fee THEN
    RETURN json_build_object('ok', false, 'error_code', 'price_below_platform_fee',
      'error_ar', 'سعر التوصيل أقل من الحد الأدنى للمنصة');
  END IF;

  v_rider_earning := v_delivery.payout_amount - v_platform_fee;

  -- ── Determine earning availability ────────────────────────────────────────
  -- First 10 deliveries = trial (no commission deducted, earning goes to available)
  v_is_trial := v_driver.trial_deliveries_completed < 10;

  -- For the current model: during trial, earning is available immediately.
  -- After trial: earning goes to under_review until Admin approves.
  -- (Adjust threshold or review policy as needed via Admin.)
  v_review_status := CASE WHEN v_is_trial THEN 'available' ELSE 'under_review' END;

  -- ── Idempotency key for earning ledger ────────────────────────────────────
  v_idem_key := 'earning-' || p_delivery_id::TEXT;

  -- ── Insert immutable earning ledger entry (idempotent) ────────────────────
  INSERT INTO driver_balance_transactions (
    driver_user_id,
    type,
    amount,
    delivery_id,
    description,
    idempotency_key
  )
  VALUES (
    v_caller_id,
    'rider_earning',
    v_rider_earning,
    p_delivery_id,
    'Rider earning for delivery ' || p_delivery_id::TEXT,
    v_idem_key
  )
  ON CONFLICT (idempotency_key) DO NOTHING;

  -- ── Insert/update rider_earnings_review if needed ─────────────────────────
  IF v_review_status = 'under_review' THEN
    INSERT INTO rider_earnings_review (
      driver_user_id,
      delivery_id,
      amount,
      status
    )
    VALUES (
      v_caller_id,
      p_delivery_id,
      v_rider_earning,
      'under_review'
    )
    ON CONFLICT (delivery_id) DO NOTHING;
  END IF;

  -- ── Update Rider profile: counters + operational state reset ──────────────
  UPDATE driver_profiles
  SET
    trial_deliveries_completed = trial_deliveries_completed + 1,
    total_deliveries           = COALESCE(total_deliveries, 0) + 1,
    -- Only add to available balance during trial or after review
    balance = CASE WHEN v_review_status = 'available'
                   THEN balance + v_rider_earning
                   ELSE balance
              END,
    driver_status = 'online',
    is_online     = true,
    updated_at    = NOW()
  WHERE user_id = v_caller_id;

  -- ── Mark delivery delivered ───────────────────────────────────────────────
  UPDATE deliveries
  SET    status       = 'delivered',
         delivered_at = NOW(),
         updated_at   = NOW()
  WHERE  id = p_delivery_id;

  -- ── Append immutable delivery event ──────────────────────────────────────
  INSERT INTO delivery_events (delivery_id, event_type, actor_id, metadata)
  VALUES (p_delivery_id, 'delivered', v_caller_id,
          jsonb_build_object(
            'rider_earning', v_rider_earning,
            'review_status', v_review_status,
            'is_trial',      v_is_trial
          ));

  RETURN json_build_object(
    'ok',             true,
    'rider_earning',  v_rider_earning,
    'review_status',  v_review_status,
    'is_trial',       v_is_trial
  );
END;
$$;

GRANT  EXECUTE ON FUNCTION complete_delivery_atomic(UUID) TO authenticated;
REVOKE EXECUTE ON FUNCTION complete_delivery_atomic(UUID) FROM anon;

-- ─── 4. process_paymob_payment: add unique transaction guard ─────────────────
-- Prevent duplicate payment processing for the same Paymob transaction ID.
ALTER TABLE public.payment_intents
  ADD COLUMN IF NOT EXISTS paymob_transaction_id TEXT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_intents_transaction_id
  ON public.payment_intents (paymob_transaction_id)
  WHERE paymob_transaction_id IS NOT NULL;

-- Updated function: enforces unique transaction ID before processing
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

  -- Unique transaction ID guard: reject if this transaction_id was already processed
  -- for a DIFFERENT intent (duplicate callback for wrong intent)
  IF p_transaction_id IS NOT NULL AND p_transaction_id <> '' THEN
    IF EXISTS (
      SELECT 1 FROM payment_intents
      WHERE  paymob_transaction_id = p_transaction_id
        AND  id <> p_intent_id
    ) THEN
      RETURN json_build_object('ok', false, 'reason', 'duplicate_transaction_id',
        'transaction_id', p_transaction_id);
    END IF;
  END IF;

  -- Amount + currency guard (delivery payments only)
  v_stored_currency := UPPER(COALESCE(v_intent.currency, 'EGP'));
  IF v_intent.intent_type = 'delivery_payment' THEN
    IF p_amount_cents <> v_intent.amount_cents OR UPPER(p_currency) <> v_stored_currency THEN
      RETURN json_build_object(
        'ok',                false,
        'reason',            'amount_currency_mismatch',
        'expected_cents',    v_intent.amount_cents,
        'received_cents',    p_amount_cents,
        'expected_currency', v_stored_currency,
        'received_currency', UPPER(p_currency)
      );
    END IF;
  END IF;

  -- Failed payment
  IF NOT p_success THEN
    UPDATE payment_intents
    SET    status                = 'failed',
           paymob_transaction_id = p_transaction_id,
           updated_at            = NOW()
    WHERE  id = p_intent_id;
    RETURN json_build_object('ok', true, 'reason', 'marked_failed');
  END IF;

  -- Successful delivery payment
  IF v_intent.intent_type = 'delivery_payment' THEN
    UPDATE payment_intents
    SET    status                = 'paid',
           paymob_transaction_id = p_transaction_id,
           updated_at            = NOW()
    WHERE  id = p_intent_id;

    IF v_intent.delivery_id IS NOT NULL THEN
      SELECT status, payment_status
      INTO   v_delivery
      FROM   deliveries
      WHERE  id = v_intent.delivery_id
      FOR UPDATE;

      IF FOUND AND v_delivery.status = 'pending'
         AND v_delivery.payment_status IS DISTINCT FROM 'paid' THEN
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

  -- card_save success (token handled by TOKEN callback in Edge Function)
  UPDATE payment_intents
  SET    status                = 'card_saved',
         paymob_transaction_id = p_transaction_id,
         updated_at            = NOW()
  WHERE  id = p_intent_id;

  RETURN json_build_object('ok', true, 'reason', 'card_save_processed');
END;
$$;

-- Only Edge Functions (service role) may call this
REVOKE EXECUTE ON FUNCTION process_paymob_payment(UUID, TEXT, BOOLEAN, BIGINT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION process_paymob_payment(UUID, TEXT, BOOLEAN, BIGINT, TEXT)
  TO service_role;

COMMENT ON FUNCTION complete_delivery_atomic(UUID) IS
  'Atomically completes a delivery: validates Rider, locks delivery, reads immutable '
  'pricing snapshot, inserts idempotent earning ledger entry, resets Rider state, '
  'marks delivered. Client must NOT perform any financial writes after calling this.';
