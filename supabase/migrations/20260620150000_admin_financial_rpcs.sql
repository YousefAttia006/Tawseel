-- =============================================================================
-- TW-007: Admin financial RPCs — Rider balance adjustment and payout
-- All RPCs: Admin-only, SECURITY DEFINER, idempotent where applicable.
-- =============================================================================

-- ─── rider_payout_requests ────────────────────────────────────────────────────
-- Tracks Admin-initiated payouts so payout history is auditable and idempotent.

CREATE TABLE IF NOT EXISTS public.rider_payout_requests (
  id              UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_user_id   UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  amount_egp      NUMERIC(10,2) NOT NULL CHECK (amount_egp > 0),
  reason          TEXT        NOT NULL,
  status          TEXT        NOT NULL DEFAULT 'pending'
                              CHECK (status IN ('pending', 'paid', 'failed')),
  idempotency_key TEXT        NOT NULL,
  processed_by    UUID        NOT NULL REFERENCES auth.users(id),
  processed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  notes           TEXT        NULL,

  CONSTRAINT uq_rider_payout_requests_idem UNIQUE (idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_rider_payout_requests_rider
  ON public.rider_payout_requests (rider_user_id);

ALTER TABLE public.rider_payout_requests ENABLE ROW LEVEL SECURITY;

-- Riders can see their own payout requests
CREATE POLICY "rider_read_own_payout_requests"
  ON public.rider_payout_requests
  FOR SELECT
  USING (rider_user_id = auth.uid());

-- Admins can read all
CREATE POLICY "admin_read_payout_requests"
  ON public.rider_payout_requests
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.user_roles ur
      WHERE ur.user_id = auth.uid() AND ur.role = 'admin'
    )
  );

-- =============================================================================
-- admin_adjust_rider_balance(rider_id, amount, reason, type, idempotency_key)
-- =============================================================================
-- Admin-only. Positive amount = credit; negative = debit.
-- type: 'admin_credit' | 'admin_debit' | 'admin_correction'
-- Returns {ok, new_balance, error?}

CREATE OR REPLACE FUNCTION public.admin_adjust_rider_balance(
  p_rider_user_id  UUID,
  p_amount         NUMERIC,        -- positive = credit, negative = debit
  p_reason         TEXT,
  p_type           TEXT DEFAULT 'admin_correction',  -- 'admin_credit'|'admin_debit'|'admin_correction'
  p_idempotency_key TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_admin_id   UUID;
  v_new_balance NUMERIC;
  v_idem_key   TEXT;
BEGIN
  -- Caller must be Admin
  v_admin_id := auth.uid();
  IF NOT EXISTS (
    SELECT 1 FROM user_roles WHERE user_id = v_admin_id AND role = 'admin'
  ) THEN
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

  -- Build idempotency key if not provided
  v_idem_key := COALESCE(
    p_idempotency_key,
    'admin-adj-' || p_rider_user_id::TEXT || '-' || NOW()::TEXT
  );

  -- Idempotency: if this key already exists, return existing outcome
  IF EXISTS (
    SELECT 1 FROM driver_balance_transactions WHERE idempotency_key = v_idem_key
  ) THEN
    RETURN jsonb_build_object(
      'ok', true,
      'idempotent', true,
      'new_balance', (SELECT balance FROM driver_profiles WHERE user_id = p_rider_user_id)
    );
  END IF;

  -- Verify Rider exists
  IF NOT EXISTS (SELECT 1 FROM driver_profiles WHERE user_id = p_rider_user_id) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'rider_not_found');
  END IF;

  -- Guard: debit cannot exceed current balance (prevent negative balance)
  IF p_amount < 0 THEN
    SELECT balance INTO v_new_balance FROM driver_profiles WHERE user_id = p_rider_user_id FOR UPDATE;
    IF v_new_balance + p_amount < 0 THEN
      RETURN jsonb_build_object(
        'ok', false,
        'error', 'insufficient_balance',
        'current_balance', v_new_balance,
        'requested_debit', abs(p_amount)
      );
    END IF;
  END IF;

  -- Apply balance delta atomically
  UPDATE driver_profiles
  SET balance = balance + p_amount
  WHERE user_id = p_rider_user_id
  RETURNING balance INTO v_new_balance;

  -- Ledger entry (idempotent)
  INSERT INTO driver_balance_transactions (
    driver_user_id, type, amount, description, idempotency_key
  ) VALUES (
    p_rider_user_id,
    p_type,
    p_amount,
    p_reason,
    v_idem_key
  );

  -- Audit event
  INSERT INTO delivery_events (event_type, actor_user_id, metadata)
  VALUES (
    'admin_balance_adjustment',
    v_admin_id,
    jsonb_build_object(
      'rider_user_id', p_rider_user_id,
      'amount', p_amount,
      'type', p_type,
      'reason', p_reason,
      'new_balance', v_new_balance
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'new_balance', v_new_balance,
    'amount_applied', p_amount
  );
END;
$$;

-- =============================================================================
-- admin_payout_rider(rider_id, amount, reason, idempotency_key)
-- =============================================================================
-- Admin-only. Records a payout and deducts it from the Rider's Supabase balance.
-- The actual money transfer (bank, Instapay, etc.) is done manually outside the
-- system — this function only tracks it.

CREATE OR REPLACE FUNCTION public.admin_payout_rider(
  p_rider_user_id  UUID,
  p_amount_egp     NUMERIC,
  p_reason         TEXT,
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
  IF NOT EXISTS (
    SELECT 1 FROM user_roles WHERE user_id = v_admin_id AND role = 'admin'
  ) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'admin_only');
  END IF;

  IF p_reason IS NULL OR trim(p_reason) = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reason_required');
  END IF;

  IF p_amount_egp <= 0 THEN
    RETURN jsonb_build_object('ok', false, 'error', 'amount_must_be_positive');
  END IF;

  -- Idempotency
  SELECT id INTO v_req_id
  FROM rider_payout_requests WHERE idempotency_key = p_idempotency_key;
  IF FOUND THEN
    RETURN jsonb_build_object(
      'ok', true, 'idempotent', true, 'payout_request_id', v_req_id,
      'new_balance', (SELECT balance FROM driver_profiles WHERE user_id = p_rider_user_id)
    );
  END IF;

  -- Verify Rider and check balance
  SELECT balance INTO v_new_balance
  FROM driver_profiles WHERE user_id = p_rider_user_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'rider_not_found');
  END IF;

  IF v_new_balance < p_amount_egp THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'insufficient_balance',
      'current_balance', v_new_balance,
      'requested_payout', p_amount_egp
    );
  END IF;

  -- Deduct from Rider balance
  UPDATE driver_profiles
  SET balance = balance - p_amount_egp
  WHERE user_id = p_rider_user_id
  RETURNING balance INTO v_new_balance;

  -- Ledger
  INSERT INTO driver_balance_transactions (
    driver_user_id, type, amount, description, idempotency_key
  ) VALUES (
    p_rider_user_id,
    'payout',
    -p_amount_egp,
    'Payout: ' || p_reason,
    'payout-' || p_idempotency_key
  );

  -- Payout request record
  INSERT INTO rider_payout_requests (
    rider_user_id, amount_egp, reason, status, idempotency_key, processed_by
  ) VALUES (
    p_rider_user_id, p_amount_egp, p_reason, 'paid', p_idempotency_key, v_admin_id
  )
  RETURNING id INTO v_req_id;

  -- Audit
  INSERT INTO delivery_events (event_type, actor_user_id, metadata)
  VALUES (
    'admin_rider_payout',
    v_admin_id,
    jsonb_build_object(
      'rider_user_id', p_rider_user_id,
      'amount_egp', p_amount_egp,
      'reason', p_reason,
      'payout_request_id', v_req_id,
      'remaining_balance', v_new_balance
    )
  );

  RETURN jsonb_build_object(
    'ok', true,
    'payout_request_id', v_req_id,
    'new_balance', v_new_balance,
    'paid_out_egp', p_amount_egp
  );
END;
$$;
