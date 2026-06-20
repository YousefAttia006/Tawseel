-- =============================================================================
-- Migration: FPD-001 + FPD-002 — completion RPC + admin financial audit
-- Version  : 20260621000000
-- Forward-only corrective migration.
--
-- FPD-001 complete_delivery_atomic:
--   * v_store_total declared in the OUTER DECLARE (was an inline DECLARE block)
--   * canonical delivery + earnings-review columns (already correct, retained)
--   * requires valid arrived_dropoff_at
--   * earning / review / event created exactly once (idempotent guards)
--   * Rider reset exactly once (guarded by en_route -> delivered transition)
--   * idempotent success on re-call (already_delivered)
--
-- FPD-002 admin financial audit:
--   * stop writing delivery_events with delivery_id = NULL
--   * dedicated immutable admin_financial_audit table
--   * admin authorization, reason required, idempotency, atomic rollback
--   * admin_adjust_rider_balance + admin_payout_rider now write to it
-- =============================================================================

-- ── FPD-002.a: dedicated admin financial audit table ─────────────────────────
CREATE TABLE IF NOT EXISTS public.admin_financial_audit (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_admin_id  uuid        NOT NULL REFERENCES auth.users(id),
  event_type      text        NOT NULL
                  CHECK (event_type IN ('rider_balance_adjustment','rider_payout','refund')),
  rider_user_id   uuid        REFERENCES auth.users(id),
  delivery_id     uuid        REFERENCES public.deliveries(id) ON DELETE SET NULL,
  amount          numeric,
  reason          text        NOT NULL CHECK (length(trim(reason)) > 0),
  idempotency_key text        NOT NULL,
  payload         jsonb       NOT NULL DEFAULT '{}',
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_admin_financial_audit_idem UNIQUE (event_type, idempotency_key)
);

ALTER TABLE public.admin_financial_audit ENABLE ROW LEVEL SECURITY;

-- Admins may read; nobody may write directly (writes go through SECURITY DEFINER fns).
DROP POLICY IF EXISTS "Admins read financial audit" ON public.admin_financial_audit;
CREATE POLICY "Admins read financial audit"
ON public.admin_financial_audit FOR SELECT TO authenticated
USING (public.has_role(auth.uid(), 'admin'::app_role));

REVOKE INSERT, UPDATE, DELETE ON public.admin_financial_audit FROM authenticated, anon;

-- Immutability: block UPDATE/DELETE for everyone, including service_role / table owner.
CREATE OR REPLACE FUNCTION public.block_admin_financial_audit_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'admin_financial_audit rows are immutable (append-only)';
END;
$$;

DROP TRIGGER IF EXISTS trg_block_admin_financial_audit_mutation ON public.admin_financial_audit;
CREATE TRIGGER trg_block_admin_financial_audit_mutation
  BEFORE UPDATE OR DELETE ON public.admin_financial_audit
  FOR EACH ROW EXECUTE FUNCTION public.block_admin_financial_audit_mutation();
-- ENABLE ALWAYS so the immutability guard fires even under session_replication_role=replica.
ALTER TABLE public.admin_financial_audit
  ENABLE ALWAYS TRIGGER trg_block_admin_financial_audit_mutation;

-- ── FPD-001.pre: rider_earnings_review unique constraint must be non-deferrable ─
-- 20260620240000 created it DEFERRABLE INITIALLY DEFERRED, which Postgres rejects
-- as an ON CONFLICT arbiter. Recreate as a plain unique constraint so the
-- "exactly once" earnings-review upsert in complete_delivery_atomic works.
ALTER TABLE public.rider_earnings_review
  DROP CONSTRAINT IF EXISTS uq_rider_earnings_review_delivery_id;
ALTER TABLE public.rider_earnings_review
  ADD CONSTRAINT uq_rider_earnings_review_delivery_id UNIQUE (delivery_id);

-- ── FPD-001: complete_delivery_atomic (v_store_total in outer DECLARE) ────────
CREATE OR REPLACE FUNCTION public.complete_delivery_atomic(p_delivery_id UUID)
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
  v_store_total   NUMERIC;     -- FPD-001: declared in the outer DECLARE block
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

  -- Idempotency: already delivered -> idempotent success
  IF v_delivery.status = 'delivered' THEN
    RETURN json_build_object('ok', true, 'reason', 'already_delivered',
      'delivered_at', v_delivery.delivered_at);
  END IF;

  IF v_delivery.status <> 'en_route' THEN
    RETURN json_build_object('ok', false, 'error_code', 'wrong_state',
      'current_status', v_delivery.status);
  END IF;

  -- Require arrived_dropoff_at (rider_arrive_destination must run first)
  IF v_delivery.arrived_dropoff_at IS NULL THEN
    RETURN json_build_object('ok', false, 'error_code', 'not_arrived_at_destination');
  END IF;

  -- Canonical store total; fall back to payout_amount for legacy rows
  v_store_total := COALESCE(v_delivery.store_total_amount, v_delivery.payout_amount);

  IF v_store_total IS NULL OR v_store_total <= 0 THEN
    RETURN json_build_object('ok', false, 'error_code', 'no_pricing_snapshot');
  END IF;
  IF v_store_total < v_platform_fee THEN
    RETURN json_build_object('ok', false, 'error_code', 'price_below_platform_fee');
  END IF;

  v_rider_earning := v_store_total - v_platform_fee;
  v_is_trial      := v_driver.trial_deliveries_completed < 10;
  v_idem_key      := 'earning-' || p_delivery_id::TEXT;

  -- Earning ledger entry — created exactly once
  INSERT INTO driver_balance_transactions (
    driver_user_id, type, amount, delivery_id, description, idempotency_key
  ) VALUES (
    v_caller_id, 'rider_earning', v_rider_earning, p_delivery_id,
    'Rider earning for delivery ' || p_delivery_id::TEXT, v_idem_key
  )
  -- Matches the partial unique index uq_driver_balance_transactions_idem.
  ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING;

  -- Earnings review row (non-trial) — created exactly once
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

  -- Reset Rider exactly once (guarded by the en_route -> delivered transition below)
  UPDATE driver_profiles
  SET trial_deliveries_completed = trial_deliveries_completed + 1,
      total_deliveries           = COALESCE(total_deliveries, 0) + 1,
      balance = CASE WHEN v_is_trial THEN balance + v_rider_earning ELSE balance END,
      driver_status = 'online',
      is_online     = true,
      updated_at    = NOW()
  WHERE user_id = v_caller_id;

  -- Mark delivery delivered (the single-row transition that gates this whole block)
  UPDATE deliveries
  SET status       = 'delivered',
      delivered_at = NOW(),
      updated_at   = NOW()
  WHERE id = p_delivery_id AND status = 'en_route';
  GET DIAGNOSTICS v_rows_changed = ROW_COUNT;
  IF v_rows_changed <> 1 THEN
    RAISE EXCEPTION 'delivery update affected % rows, expected 1', v_rows_changed;
  END IF;

  -- Immutable audit event — created exactly once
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

GRANT  EXECUTE ON FUNCTION public.complete_delivery_atomic(UUID) TO authenticated;
REVOKE EXECUTE ON FUNCTION public.complete_delivery_atomic(UUID) FROM anon;

-- ── FPD-002.b: admin_adjust_rider_balance writes to admin_financial_audit ─────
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

  -- FPD-002: dedicated immutable audit (no more delivery_events with NULL delivery_id)
  INSERT INTO admin_financial_audit (
    actor_admin_id, event_type, rider_user_id, amount, reason, idempotency_key, payload
  ) VALUES (
    v_admin_id, 'rider_balance_adjustment', p_rider_user_id, p_amount, p_reason, v_idem_key,
    jsonb_build_object('type', p_type, 'new_balance', v_new_balance)
  );

  RETURN jsonb_build_object('ok', true, 'new_balance', v_new_balance, 'amount_applied', p_amount);
END;
$$;

-- ── FPD-002.c: admin_payout_rider writes to admin_financial_audit ─────────────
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

  -- FPD-002: dedicated immutable audit (no more delivery_events with NULL delivery_id)
  INSERT INTO admin_financial_audit (
    actor_admin_id, event_type, rider_user_id, amount, reason, idempotency_key, payload
  ) VALUES (
    v_admin_id, 'rider_payout', p_rider_user_id, p_amount_egp, p_reason, p_idempotency_key,
    jsonb_build_object('payout_request_id', v_req_id, 'remaining_balance', v_new_balance)
  );

  RETURN jsonb_build_object('ok', true, 'payout_request_id', v_req_id,
    'new_balance', v_new_balance, 'paid_out_egp', p_amount_egp);
END;
$$;

-- Preserve existing grants on the admin functions (signatures unchanged).
REVOKE EXECUTE ON FUNCTION public.admin_adjust_rider_balance(UUID, NUMERIC, TEXT, TEXT, TEXT)
  FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.admin_adjust_rider_balance(UUID, NUMERIC, TEXT, TEXT, TEXT)
  TO authenticated;
REVOKE EXECUTE ON FUNCTION public.admin_payout_rider(UUID, NUMERIC, TEXT, TEXT)
  FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.admin_payout_rider(UUID, NUMERIC, TEXT, TEXT)
  TO authenticated;
