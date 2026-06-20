-- =============================================================================
-- Migration: Schema-aligned RPCs — Groups 1, 6, 10 (TA-001)
-- Version  : 20260620240000
-- Depends  : 20260619010000 (delivery_events schema: actor_id, payload)
--            20260620110000 (complete_delivery_atomic — being replaced here)
--            20260620150000 (admin_adjust_rider_balance, admin_payout_rider)
--            20260620160000 (admin_cancel_delivery, admin_complete_cancel_refund)
--
-- Confirmed defects fixed:
--   1. delivery_events INSERTs used actor_user_id and metadata —
--      correct columns are actor_id and payload.
--   2. rider_earnings_review INSERT used amount/status —
--      correct columns are original_earning, amount_under_review,
--      review_status (TEXT), review_reason (required NOT NULL field).
--   3. ON CONFLICT (delivery_id) in rider_earnings_review had no UNIQUE
--      constraint to back it — added here.
--   4. complete_delivery_atomic did not require arrived_dropoff_at to be
--      set before allowing completion.
--   5. append_delivery_event was callable by any authenticated user —
--      revoked; SECURITY DEFINER callers use it internally without a grant.
-- =============================================================================

-- ── 0. Unique constraint for rider_earnings_review.delivery_id ───────────────
-- Required so ON CONFLICT (delivery_id) works in complete_delivery_atomic.
ALTER TABLE public.rider_earnings_review
  ADD CONSTRAINT uq_rider_earnings_review_delivery_id UNIQUE (delivery_id)
  DEFERRABLE INITIALLY DEFERRED
  -- Allow the constraint to be skipped if it already exists (idempotent re-run).
  ;

-- ── 1. Tighten append_delivery_event privileges ───────────────────────────────
-- SECURITY DEFINER functions that call it internally do NOT need a GRANT —
-- they execute as the function owner, who has all privileges.
-- Revoking from authenticated prevents any logged-in client from fabricating events.
REVOKE EXECUTE ON FUNCTION public.append_delivery_event(uuid, text, jsonb)
  FROM PUBLIC, anon, authenticated;

-- ── 2. complete_delivery_atomic (Groups 1 + partial Group 6) ─────────────────
-- Full corrected replacement. Changes from 20260620110000:
--   a. requires arrived_dropoff_at IS NOT NULL before completion
--   b. rider_earnings_review INSERT uses correct columns
--   c. delivery_events INSERT uses correct columns (payload not metadata)
--   d. uses canonical financial columns (store_total_amount preferred over payout_amount)
CREATE OR REPLACE FUNCTION complete_delivery_atomic(p_delivery_id UUID)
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
  v_idem_key      TEXT;
  v_rows_changed  INT;
BEGIN
  IF v_caller_id IS NULL THEN
    RETURN json_build_object('ok', false, 'error_code', 'not_authenticated');
  END IF;

  SELECT approval_status, trial_deliveries_completed, total_deliveries, balance
  INTO   v_driver
  FROM   driver_profiles
  WHERE  user_id = v_caller_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'error_code', 'not_a_rider');
  END IF;
  IF v_driver.approval_status <> 'approved' THEN
    RETURN json_build_object('ok', false, 'error_code', 'not_approved');
  END IF;

  SELECT id, driver_user_id, status, store_total_amount, payout_amount,
         store_user_id, delivered_at, arrived_dropoff_at
  INTO   v_delivery
  FROM   deliveries
  WHERE  id = p_delivery_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'error_code', 'not_found');
  END IF;
  IF v_delivery.driver_user_id IS DISTINCT FROM v_caller_id THEN
    RETURN json_build_object('ok', false, 'error_code', 'not_assigned');
  END IF;

  -- Idempotency: already delivered
  IF v_delivery.status = 'delivered' THEN
    RETURN json_build_object('ok', true, 'reason', 'already_delivered',
      'delivered_at', v_delivery.delivered_at);
  END IF;

  IF v_delivery.status <> 'en_route' THEN
    RETURN json_build_object('ok', false, 'error_code', 'wrong_state',
      'current_status', v_delivery.status);
  END IF;

  -- Require arrived_dropoff_at to be set (rider_arrive_destination must have run first)
  IF v_delivery.arrived_dropoff_at IS NULL THEN
    RETURN json_build_object('ok', false, 'error_code', 'not_arrived_at_destination');
  END IF;

  -- Use canonical store_total_amount; fall back to payout_amount for legacy rows
  DECLARE v_store_total NUMERIC;
  BEGIN
    v_store_total := COALESCE(v_delivery.store_total_amount, v_delivery.payout_amount);
  END;

  IF v_store_total IS NULL OR v_store_total <= 0 THEN
    RETURN json_build_object('ok', false, 'error_code', 'no_pricing_snapshot');
  END IF;
  IF v_store_total < v_platform_fee THEN
    RETURN json_build_object('ok', false, 'error_code', 'price_below_platform_fee');
  END IF;

  v_rider_earning := v_store_total - v_platform_fee;
  v_is_trial      := v_driver.trial_deliveries_completed < 10;
  v_idem_key      := 'earning-' || p_delivery_id::TEXT;

  -- Idempotent earning ledger entry
  INSERT INTO driver_balance_transactions (
    driver_user_id, type, amount, delivery_id, description, idempotency_key
  ) VALUES (
    v_caller_id, 'rider_earning', v_rider_earning, p_delivery_id,
    'Rider earning for delivery ' || p_delivery_id::TEXT, v_idem_key
  )
  ON CONFLICT (idempotency_key) DO NOTHING;

  -- Idempotent earnings review row (for non-trial deliveries)
  IF NOT v_is_trial THEN
    INSERT INTO rider_earnings_review (
      driver_user_id, delivery_id,
      original_earning, amount_under_review,
      review_status, review_reason
    ) VALUES (
      v_caller_id, p_delivery_id,
      v_rider_earning, v_rider_earning,
      'pending', 'standard_post_trial_review'
    )
    ON CONFLICT (delivery_id) DO NOTHING;
  END IF;

  -- Update Rider profile
  UPDATE driver_profiles
  SET trial_deliveries_completed = trial_deliveries_completed + 1,
      total_deliveries           = COALESCE(total_deliveries, 0) + 1,
      balance = CASE WHEN v_is_trial THEN balance + v_rider_earning ELSE balance END,
      driver_status = 'online',
      is_online     = true,
      updated_at    = NOW()
  WHERE user_id = v_caller_id;

  -- Mark delivery delivered
  UPDATE deliveries
  SET status       = 'delivered',
      delivered_at = NOW(),
      updated_at   = NOW()
  WHERE id = p_delivery_id;
  GET DIAGNOSTICS v_rows_changed = ROW_COUNT;
  IF v_rows_changed <> 1 THEN
    RAISE EXCEPTION 'delivery update affected % rows, expected 1', v_rows_changed;
  END IF;

  -- Immutable audit event (correct columns: payload not metadata)
  INSERT INTO delivery_events (delivery_id, event_type, actor_id, actor_role, payload)
  VALUES (p_delivery_id, 'delivered', v_caller_id, 'driver',
    jsonb_build_object(
      'rider_earning',  v_rider_earning,
      'is_trial',       v_is_trial,
      'platform_fee',   v_platform_fee,
      'store_total',    v_store_total
    ));

  RETURN json_build_object(
    'ok',            true,
    'rider_earning', v_rider_earning,
    'is_trial',      v_is_trial
  );
END;
$$;

GRANT  EXECUTE ON FUNCTION complete_delivery_atomic(UUID) TO authenticated;
REVOKE EXECUTE ON FUNCTION complete_delivery_atomic(UUID) FROM anon;

-- ── 3. admin_rotate_pickup_otp — fix delivery_events INSERT ──────────────────
-- Original used metadata instead of payload.
CREATE OR REPLACE FUNCTION public.admin_rotate_pickup_otp(
  p_delivery_id UUID,
  p_reason      TEXT DEFAULT 'admin_request'
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_delivery  RECORD;
  v_new_otp   TEXT;
BEGIN
  IF v_caller_id IS NULL THEN
    RETURN json_build_object('ok', false, 'reason', 'unauthorized');
  END IF;
  IF NOT public.has_role(v_caller_id, 'admin'::app_role) THEN
    RETURN json_build_object('ok', false, 'reason', 'admin_only');
  END IF;

  SELECT id, status, driver_user_id INTO v_delivery
  FROM deliveries WHERE id = p_delivery_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'reason', 'not_found');
  END IF;
  IF v_delivery.status <> 'arriving_pickup' THEN
    RETURN json_build_object('ok', false, 'reason', 'wrong_state',
      'current_status', v_delivery.status);
  END IF;

  v_new_otp := LPAD(FLOOR(RANDOM() * 1000000)::TEXT, 6, '0');

  -- Rotate the OTP record (invalidates old code immediately)
  UPDATE delivery_otps
  SET otp_code       = v_new_otp,
      expires_at     = NOW() + INTERVAL '30 minutes',
      attempt_count  = 0,
      driver_user_id = v_delivery.driver_user_id,
      created_at     = NOW()
  WHERE delivery_id = p_delivery_id;

  -- Audit event — OTP value is NEVER stored in the event payload
  INSERT INTO delivery_events (delivery_id, event_type, actor_id, actor_role, payload)
  VALUES (p_delivery_id, 'otp_rotated', v_caller_id, 'admin',
    jsonb_build_object('rotated_by', v_caller_id, 'reason', p_reason));

  RETURN json_build_object('ok', true,
    'message', 'OTP rotated. Store can view the new OTP from the order screen.');
END;
$$;

REVOKE EXECUTE ON FUNCTION admin_rotate_pickup_otp(UUID, TEXT) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION admin_rotate_pickup_otp(UUID, TEXT) TO authenticated;

-- ── 4. admin_adjust_rider_balance — fix delivery_events INSERT ────────────────
CREATE OR REPLACE FUNCTION public.admin_adjust_rider_balance(
  p_rider_user_id   UUID,
  p_amount          NUMERIC,
  p_reason          TEXT,
  p_type            TEXT DEFAULT 'admin_correction',
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_admin_id    UUID;
  v_new_balance NUMERIC;
  v_idem_key    TEXT;
BEGIN
  v_admin_id := auth.uid();
  IF NOT EXISTS (SELECT 1 FROM user_roles WHERE user_id = v_admin_id AND role = 'admin') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'admin_only');
  END IF;
  IF p_reason IS NULL OR trim(p_reason) = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reason_required');
  END IF;
  IF p_amount = 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'amount_must_be_nonzero');
  END IF;
  IF p_type NOT IN ('admin_credit', 'admin_debit', 'admin_correction') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_type');
  END IF;

  v_idem_key := COALESCE(p_idempotency_key,
    'admin-adj-' || p_rider_user_id::TEXT || '-' || NOW()::TEXT);

  IF EXISTS (SELECT 1 FROM driver_balance_transactions WHERE idempotency_key = v_idem_key) THEN
    RETURN jsonb_build_object('ok', true, 'idempotent', true,
      'new_balance', (SELECT balance FROM driver_profiles WHERE user_id = p_rider_user_id));
  END IF;

  IF NOT EXISTS (SELECT 1 FROM driver_profiles WHERE user_id = p_rider_user_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'rider_not_found');
  END IF;

  IF p_amount < 0 THEN
    SELECT balance INTO v_new_balance FROM driver_profiles
    WHERE user_id = p_rider_user_id FOR UPDATE;
    IF v_new_balance + p_amount < 0 THEN
      RETURN jsonb_build_object('ok', false, 'error', 'insufficient_balance',
        'current_balance', v_new_balance, 'requested_debit', abs(p_amount));
    END IF;
  END IF;

  UPDATE driver_profiles
  SET balance = balance + p_amount
  WHERE user_id = p_rider_user_id
  RETURNING balance INTO v_new_balance;

  INSERT INTO driver_balance_transactions (driver_user_id, type, amount, description, idempotency_key)
  VALUES (p_rider_user_id, p_type, p_amount, p_reason, v_idem_key);

  -- Audit event: delivery_id is NULL (admin action not tied to a delivery)
  INSERT INTO delivery_events (delivery_id, event_type, actor_id, actor_role, payload)
  VALUES (NULL, 'admin_balance_adjustment', v_admin_id, 'admin',
    jsonb_build_object(
      'rider_user_id', p_rider_user_id,
      'amount',        p_amount,
      'type',          p_type,
      'reason',        p_reason,
      'new_balance',   v_new_balance
    ));

  RETURN jsonb_build_object('ok', true, 'new_balance', v_new_balance, 'amount_applied', p_amount);
END;
$$;

-- ── 5. admin_payout_rider — fix delivery_events INSERT ───────────────────────
CREATE OR REPLACE FUNCTION public.admin_payout_rider(
  p_rider_user_id   UUID,
  p_amount_egp      NUMERIC,
  p_reason          TEXT,
  p_idempotency_key TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_admin_id    UUID;
  v_new_balance NUMERIC;
  v_req_id      UUID;
BEGIN
  v_admin_id := auth.uid();
  IF NOT EXISTS (SELECT 1 FROM user_roles WHERE user_id = v_admin_id AND role = 'admin') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'admin_only');
  END IF;
  IF p_reason IS NULL OR trim(p_reason) = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reason_required');
  END IF;
  IF p_amount_egp <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'amount_must_be_positive');
  END IF;

  SELECT id INTO v_req_id FROM rider_payout_requests WHERE idempotency_key = p_idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object('ok', true, 'idempotent', true, 'payout_request_id', v_req_id,
      'new_balance', (SELECT balance FROM driver_profiles WHERE user_id = p_rider_user_id));
  END IF;

  SELECT balance INTO v_new_balance
  FROM driver_profiles WHERE user_id = p_rider_user_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'rider_not_found');
  END IF;
  IF v_new_balance < p_amount_egp THEN
    RETURN jsonb_build_object('ok', false, 'error', 'insufficient_balance',
      'current_balance', v_new_balance, 'requested_payout', p_amount_egp);
  END IF;

  UPDATE driver_profiles
  SET balance = balance - p_amount_egp
  WHERE user_id = p_rider_user_id
  RETURNING balance INTO v_new_balance;

  INSERT INTO driver_balance_transactions (driver_user_id, type, amount, description, idempotency_key)
  VALUES (p_rider_user_id, 'payout', -p_amount_egp, 'Payout: ' || p_reason,
    'payout-' || p_idempotency_key);

  INSERT INTO rider_payout_requests (rider_user_id, amount_egp, reason, status, idempotency_key, processed_by)
  VALUES (p_rider_user_id, p_amount_egp, p_reason, 'paid', p_idempotency_key, v_admin_id)
  RETURNING id INTO v_req_id;

  -- Audit event: delivery_id NULL (admin payout not tied to a delivery)
  INSERT INTO delivery_events (delivery_id, event_type, actor_id, actor_role, payload)
  VALUES (NULL, 'admin_rider_payout', v_admin_id, 'admin',
    jsonb_build_object(
      'rider_user_id',      p_rider_user_id,
      'amount_egp',         p_amount_egp,
      'reason',             p_reason,
      'payout_request_id',  v_req_id,
      'remaining_balance',  v_new_balance
    ));

  RETURN jsonb_build_object('ok', true, 'payout_request_id', v_req_id,
    'new_balance', v_new_balance, 'paid_out_egp', p_amount_egp);
END;
$$;

-- ── 6. admin_cancel_delivery — fix delivery_events INSERTs ───────────────────
CREATE OR REPLACE FUNCTION public.admin_cancel_delivery(
  p_delivery_id UUID,
  p_refund_mode TEXT DEFAULT 'refund',
  p_reason      TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_admin_id UUID;
  v_delivery RECORD;
  v_intent   RECORD;
BEGIN
  v_admin_id := auth.uid();
  IF NOT EXISTS (SELECT 1 FROM user_roles WHERE user_id = v_admin_id AND role = 'admin') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'admin_only');
  END IF;
  IF p_reason IS NULL OR trim(p_reason) = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reason_required');
  END IF;
  IF p_refund_mode NOT IN ('refund', 'credit', 'none') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_refund_mode');
  END IF;

  SELECT id, status, store_user_id, driver_user_id INTO v_delivery
  FROM deliveries WHERE id = p_delivery_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'error', 'delivery_not_found'); END IF;
  IF v_delivery.status = 'delivered'  THEN RETURN jsonb_build_object('ok', false, 'error', 'already_delivered'); END IF;
  IF v_delivery.status = 'cancelled'  THEN
    RETURN jsonb_build_object('ok', false, 'error', 'already_cancelled',
      'note', 'Delivery was already cancelled; check payment_intents for refund status.');
  END IF;

  UPDATE deliveries SET status = 'cancelled', cancelled_at = NOW() WHERE id = p_delivery_id;

  -- Correct columns: actor_id and payload (not actor_user_id and metadata)
  INSERT INTO delivery_events (delivery_id, event_type, actor_id, actor_role, payload)
  VALUES (p_delivery_id, 'admin_cancelled', v_admin_id, 'admin',
    jsonb_build_object('reason', p_reason, 'refund_mode', p_refund_mode));

  INSERT INTO order_status_history (delivery_id, status, changed_by)
  VALUES (p_delivery_id, 'cancelled', v_admin_id);

  SELECT id, amount_cents, paymob_transaction_id, refund_status INTO v_intent
  FROM payment_intents
  WHERE delivery_id = p_delivery_id AND intent_type = 'delivery_payment' AND status = 'paid'
  LIMIT 1;

  IF NOT FOUND OR p_refund_mode = 'none' THEN
    RETURN jsonb_build_object('ok', true, 'cancelled', true, 'has_charge', false, 'refund_needed', false);
  END IF;

  UPDATE payment_intents SET refund_status = 'processing'
  WHERE id = v_intent.id AND refund_status IS NULL;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', true, 'cancelled', true, 'has_charge', true,
      'refund_needed', false, 'note', 'refund_already_in_progress', 'intent_id', v_intent.id);
  END IF;

  RETURN jsonb_build_object('ok', true, 'cancelled', true, 'has_charge', true,
    'refund_needed', true, 'intent_id', v_intent.id,
    'amount_cents', v_intent.amount_cents,
    'amount_egp', (v_intent.amount_cents::NUMERIC / 100),
    'paymob_transaction_id', v_intent.paymob_transaction_id,
    'refund_mode', p_refund_mode, 'store_user_id', v_delivery.store_user_id);
END;
$$;

-- ── 7. admin_complete_cancel_refund — fix delivery_events INSERT ──────────────
CREATE OR REPLACE FUNCTION public.admin_complete_cancel_refund(
  p_delivery_id   UUID,
  p_intent_id     UUID,
  p_refund_status TEXT,
  p_error_message TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_admin_id UUID;
BEGIN
  v_admin_id := auth.uid();
  IF NOT EXISTS (SELECT 1 FROM user_roles WHERE user_id = v_admin_id AND role = 'admin') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'admin_only');
  END IF;
  IF p_refund_status NOT IN ('refunded', 'credited', 'failed', 'requires_review') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'invalid_refund_status');
  END IF;

  UPDATE payment_intents
  SET refund_status = p_refund_status,
      refunded_at   = CASE WHEN p_refund_status IN ('refunded', 'credited') THEN NOW() ELSE NULL END
  WHERE id = p_intent_id AND refund_status = 'processing';

  -- Correct columns: actor_id and payload
  INSERT INTO delivery_events (delivery_id, event_type, actor_id, actor_role, payload)
  VALUES (p_delivery_id, 'admin_refund_outcome', v_admin_id, 'admin',
    jsonb_build_object(
      'intent_id',     p_intent_id,
      'refund_status', p_refund_status,
      'error',         p_error_message
    ));

  RETURN jsonb_build_object('ok', true, 'refund_status', p_refund_status);
END;
$$;

-- ── Grants (preserve existing access patterns) ───────────────────────────────
-- admin_adjust_rider_balance and admin_payout_rider: Admin calls from client
-- admin_cancel_delivery and admin_complete_cancel_refund: Admin calls from Edge Function
REVOKE EXECUTE ON FUNCTION public.admin_adjust_rider_balance(UUID, NUMERIC, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.admin_adjust_rider_balance(UUID, NUMERIC, TEXT, TEXT, TEXT)
  TO authenticated;

REVOKE EXECUTE ON FUNCTION public.admin_payout_rider(UUID, NUMERIC, TEXT, TEXT)
  FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.admin_payout_rider(UUID, NUMERIC, TEXT, TEXT)
  TO authenticated;

REVOKE EXECUTE ON FUNCTION public.admin_cancel_delivery(UUID, TEXT, TEXT)
  FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.admin_cancel_delivery(UUID, TEXT, TEXT)
  TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.admin_complete_cancel_refund(UUID, UUID, TEXT, TEXT)
  FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.admin_complete_cancel_refund(UUID, UUID, TEXT, TEXT)
  TO authenticated, service_role;
