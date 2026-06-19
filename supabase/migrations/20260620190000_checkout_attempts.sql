-- =============================================================================
-- TW-005/TW-006: One trusted Store-credit checkout — attempt tracking
-- Version : 20260620190000
-- Depends : delivery_quotes/quote binding (90000), store credit RPCs (19020000),
--           payment_intents.
--
-- checkout_attempts gives the checkout-delivery Edge Function idempotency:
--   * one idempotency key -> at most one attempt row (UNIQUE)
--   * the attempt remembers its delivery_id, so a retry reuses the same delivery
--     instead of creating a second one
--   * branch + amounts are recorded server-side (client never supplies them)
-- Actual money movement stays in the existing idempotent credit RPCs
-- (spend_store_credit_and_activate_delivery / deduct_store_credit_for_card_charge),
-- whose ledger unique keys prevent double deduction / double compensation.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.checkout_attempts (
  id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotency_key    TEXT        NOT NULL,
  store_user_id      UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  quote_id           UUID        NULL,
  delivery_id        UUID        NULL REFERENCES public.deliveries(id) ON DELETE SET NULL,
  store_total_amount NUMERIC(10,2) NULL,
  credit_applied     NUMERIC(10,2) NOT NULL DEFAULT 0,
  card_amount        NUMERIC(10,2) NOT NULL DEFAULT 0,
  branch             TEXT        NULL CHECK (branch IN ('no_credit','full_credit','partial_credit')),
  payment_intent_id  UUID        NULL,
  status             TEXT        NOT NULL DEFAULT 'started'
                       CHECK (status IN ('started','card_pending','paid_by_credit','failed','compensated')),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_checkout_attempts_idem UNIQUE (idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_checkout_attempts_store ON public.checkout_attempts (store_user_id);

ALTER TABLE public.checkout_attempts ENABLE ROW LEVEL SECURITY;

CREATE POLICY "store_read_own_checkout_attempts" ON public.checkout_attempts
  FOR SELECT USING (store_user_id = auth.uid());
-- writes go through the Edge Function (service_role, bypasses RLS).

-- =============================================================================
-- begin_checkout — claim/return an idempotent checkout attempt.
-- ON CONFLICT returns the existing row, so concurrent/duplicate submissions with
-- the same key get the same attempt (and therefore the same delivery).
-- =============================================================================
CREATE OR REPLACE FUNCTION public.begin_checkout(
  p_idempotency_key TEXT,
  p_store_user_id   UUID,
  p_quote_id        UUID
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row checkout_attempts%ROWTYPE;
BEGIN
  INSERT INTO checkout_attempts (idempotency_key, store_user_id, quote_id)
  VALUES (p_idempotency_key, p_store_user_id, p_quote_id)
  ON CONFLICT (idempotency_key) DO NOTHING;

  SELECT * INTO v_row FROM checkout_attempts WHERE idempotency_key = p_idempotency_key;

  RETURN json_build_object(
    'attempt_id',        v_row.id,
    'delivery_id',       v_row.delivery_id,
    'status',            v_row.status,
    'branch',            v_row.branch,
    'store_total_amount',v_row.store_total_amount,
    'credit_applied',    v_row.credit_applied,
    'card_amount',       v_row.card_amount,
    'payment_intent_id', v_row.payment_intent_id,
    'is_new',            (v_row.delivery_id IS NULL AND v_row.status = 'started')
  );
END;
$$;

-- finalize_checkout_attempt — record the outcome of the attempt (service_role).
CREATE OR REPLACE FUNCTION public.finalize_checkout_attempt(
  p_attempt_id      UUID,
  p_delivery_id     UUID,
  p_branch          TEXT,
  p_store_total     NUMERIC,
  p_credit_applied  NUMERIC,
  p_card_amount     NUMERIC,
  p_payment_intent  UUID,
  p_status          TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE checkout_attempts
  SET delivery_id        = COALESCE(p_delivery_id, delivery_id),
      branch             = COALESCE(p_branch, branch),
      store_total_amount = COALESCE(p_store_total, store_total_amount),
      credit_applied     = COALESCE(p_credit_applied, credit_applied),
      card_amount        = COALESCE(p_card_amount, card_amount),
      payment_intent_id  = COALESCE(p_payment_intent, payment_intent_id),
      status             = COALESCE(p_status, status),
      updated_at         = NOW()
  WHERE id = p_attempt_id;
END;
$$;

GRANT EXECUTE ON FUNCTION public.begin_checkout(TEXT, UUID, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.finalize_checkout_attempt(UUID, UUID, TEXT, NUMERIC, NUMERIC, NUMERIC, UUID, TEXT) TO service_role;

COMMENT ON TABLE public.checkout_attempts IS
  'Idempotent checkout tracking for checkout-delivery. One key -> one attempt -> one delivery.';
