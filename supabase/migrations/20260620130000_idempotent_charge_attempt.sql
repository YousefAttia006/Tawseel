-- =============================================================================
-- Migration: Idempotent charge-delivery payment attempt table
-- Version  : 20260620130000
-- Status   : MANUAL APPLY REQUIRED
-- =============================================================================
--
-- Prevents double credit-deduction in charge-delivery when a client retries.
-- Instead of calling non-idempotent increment_store_credit on compensation,
-- the attempt table tracks exactly one credit deduction and one compensation
-- per idempotency key.
--
-- Adds to store_credit_ledger:
--   - idempotency_key (unique) — prevents double deduction and double compensation
--
-- New table: payment_attempts
--   Tracks the full lifecycle of one checkout attempt (credit + card charge).
--   A retry with the same idempotency_key returns the original result.
-- =============================================================================

-- ─── 1. Add idempotency_key to store_credit_ledger (if not already present) ─

ALTER TABLE public.store_credit_ledger
  ADD COLUMN IF NOT EXISTS idempotency_key TEXT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_store_credit_ledger_idem
  ON public.store_credit_ledger (idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- ─── 2. payment_attempts table ────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.payment_attempts (
  id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key      TEXT        NOT NULL,
  store_user_id        UUID        NOT NULL REFERENCES auth.users(id),
  delivery_id          UUID        NULL REFERENCES public.deliveries(id) ON DELETE SET NULL,
  total_amount_egp     NUMERIC     NOT NULL CHECK (total_amount_egp > 0),
  credit_deducted_egp  NUMERIC     NOT NULL DEFAULT 0 CHECK (credit_deducted_egp >= 0),
  card_amount_egp      NUMERIC     NOT NULL DEFAULT 0 CHECK (card_amount_egp >= 0),
  credit_status        TEXT        NOT NULL DEFAULT 'none'
                         CHECK (credit_status IN ('none', 'deducted', 'compensated')),
  card_status          TEXT        NOT NULL DEFAULT 'pending'
                         CHECK (card_status IN ('pending', 'initiated', 'paid', 'failed', 'not_needed')),
  payment_intent_id    UUID        NULL REFERENCES public.payment_intents(id),
  failure_reason       TEXT        NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_payment_attempts_idem
  ON public.payment_attempts (idempotency_key);

CREATE INDEX IF NOT EXISTS idx_payment_attempts_store_user
  ON public.payment_attempts (store_user_id);

CREATE INDEX IF NOT EXISTS idx_payment_attempts_delivery
  ON public.payment_attempts (delivery_id)
  WHERE delivery_id IS NOT NULL;

ALTER TABLE public.payment_attempts ENABLE ROW LEVEL SECURITY;

-- Stores read their own attempts
CREATE POLICY "store_read_own_payment_attempts" ON public.payment_attempts
  FOR SELECT USING (store_user_id = auth.uid());

-- Only service_role can insert/update (Edge Function uses service role key)
-- No RLS policy for INSERT/UPDATE — service role bypasses RLS

-- ─── 3. claim_payment_attempt — atomic idempotency claim ─────────────────────
--
-- Returns the existing attempt if the key already exists, or creates a new one.
-- The Edge Function must call this first; then proceed based on the returned state.

CREATE OR REPLACE FUNCTION claim_payment_attempt(
  p_idempotency_key    TEXT,
  p_store_user_id      UUID,
  p_delivery_id        UUID,
  p_total_amount_egp   NUMERIC,
  p_credit_deduct_egp  NUMERIC DEFAULT 0
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_attempt RECORD;
BEGIN
  -- Try to insert (new attempt)
  INSERT INTO payment_attempts (
    idempotency_key, store_user_id, delivery_id,
    total_amount_egp, credit_deducted_egp,
    card_amount_egp,
    credit_status,
    card_status
  )
  VALUES (
    p_idempotency_key, p_store_user_id, p_delivery_id,
    p_total_amount_egp, p_credit_deduct_egp,
    p_total_amount_egp - p_credit_deduct_egp,
    CASE WHEN p_credit_deduct_egp > 0 THEN 'deducted' ELSE 'none' END,
    CASE WHEN p_credit_deduct_egp >= p_total_amount_egp THEN 'not_needed' ELSE 'pending' END
  )
  ON CONFLICT (idempotency_key) DO NOTHING;

  -- Return current state (whether newly created or pre-existing)
  SELECT * INTO v_attempt
  FROM   payment_attempts
  WHERE  idempotency_key = p_idempotency_key;

  RETURN json_build_object(
    'attempt_id',           v_attempt.id,
    'credit_status',        v_attempt.credit_status,
    'card_status',          v_attempt.card_status,
    'credit_deducted_egp',  v_attempt.credit_deducted_egp,
    'card_amount_egp',      v_attempt.card_amount_egp,
    'payment_intent_id',    v_attempt.payment_intent_id
  );
END;
$$;

REVOKE EXECUTE ON FUNCTION claim_payment_attempt(TEXT, UUID, UUID, NUMERIC, NUMERIC)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION claim_payment_attempt(TEXT, UUID, UUID, NUMERIC, NUMERIC)
  TO service_role;

-- ─── 4. compensate_payment_attempt_credit — idempotent credit restore ─────────
--
-- Atomically returns deducted credit if the card charge failed.
-- Can only run once per attempt (credit_status must be 'deducted').

CREATE OR REPLACE FUNCTION compensate_payment_attempt_credit(
  p_attempt_id UUID
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_attempt RECORD;
BEGIN
  SELECT * INTO v_attempt
  FROM   payment_attempts
  WHERE  id = p_attempt_id
  FOR    UPDATE;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'reason', 'attempt_not_found');
  END IF;

  IF v_attempt.credit_status <> 'deducted' THEN
    -- Already compensated or nothing to compensate
    RETURN json_build_object('ok', true, 'reason', 'nothing_to_compensate',
      'credit_status', v_attempt.credit_status);
  END IF;

  IF v_attempt.credit_deducted_egp <= 0 THEN
    RETURN json_build_object('ok', true, 'reason', 'zero_deduction');
  END IF;

  -- Atomically restore credit with unique idempotency key
  INSERT INTO store_credit_ledger (
    user_id,
    amount,
    type,
    delivery_id,
    description,
    idempotency_key
  )
  VALUES (
    v_attempt.store_user_id,
    v_attempt.credit_deducted_egp,
    'compensation',
    v_attempt.delivery_id,
    'Compensation for failed card charge attempt ' || p_attempt_id::TEXT,
    'compensate-' || p_attempt_id::TEXT
  )
  ON CONFLICT (idempotency_key) DO NOTHING;

  -- Update store_credit on store_profiles
  UPDATE store_profiles
  SET    store_credit = COALESCE(store_credit, 0) + v_attempt.credit_deducted_egp,
         updated_at   = NOW()
  WHERE  user_id = v_attempt.store_user_id;

  -- Mark attempt as compensated
  UPDATE payment_attempts
  SET    credit_status = 'compensated',
         card_status   = 'failed',
         updated_at    = NOW()
  WHERE  id = p_attempt_id;

  RETURN json_build_object('ok', true, 'compensated_egp', v_attempt.credit_deducted_egp);
END;
$$;

REVOKE EXECUTE ON FUNCTION compensate_payment_attempt_credit(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION compensate_payment_attempt_credit(UUID)
  TO service_role;

COMMENT ON TABLE public.payment_attempts IS
  'Idempotent checkout attempt record. Ensures credit is deducted once and compensated once '
  'per idempotency_key regardless of retries or concurrent requests.';
