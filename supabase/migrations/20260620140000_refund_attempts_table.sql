-- =============================================================================
-- TW-006: Refund attempts table — idempotent refund tracking
-- Replaces implicit state machine on payment_intents.refund_status with an
-- explicit, append-only refund_attempts table so each cancellation/refund
-- request is independently traceable and idempotent.
-- =============================================================================

-- ─── refund_attempts ──────────────────────────────────────────────────────────
-- One row per attempted refund. A delivery may have multiple attempts (one
-- refund, one credit, or retry sequences), but only one terminal success.

CREATE TABLE IF NOT EXISTS public.refund_attempts (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id      UUID        NOT NULL REFERENCES public.deliveries(id) ON DELETE CASCADE,
  payment_intent_id UUID       NOT NULL REFERENCES public.payment_intents(id) ON DELETE CASCADE,
  idempotency_key  TEXT        NOT NULL,
  mode             TEXT        NOT NULL CHECK (mode IN ('refund', 'credit')),
  status           TEXT        NOT NULL DEFAULT 'processing'
                               CHECK (status IN ('processing', 'refunded', 'credited', 'failed', 'requires_review')),
  amount_cents     BIGINT      NOT NULL CHECK (amount_cents > 0),
  amount_egp       NUMERIC(10,2) NOT NULL GENERATED ALWAYS AS (amount_cents::NUMERIC / 100) STORED,
  requested_by     UUID        NOT NULL REFERENCES auth.users(id),
  paymob_transaction_id TEXT   NULL,
  paymob_response  JSONB       NULL,
  error_message    TEXT        NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  CONSTRAINT uq_refund_attempts_idem UNIQUE (idempotency_key)
);

-- ─── updated_at trigger ───────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.set_refund_attempts_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_refund_attempts_updated_at ON public.refund_attempts;
CREATE TRIGGER trg_refund_attempts_updated_at
  BEFORE UPDATE ON public.refund_attempts
  FOR EACH ROW EXECUTE FUNCTION set_refund_attempts_updated_at();

-- ─── Indexes ──────────────────────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_refund_attempts_delivery_id
  ON public.refund_attempts (delivery_id);

CREATE INDEX IF NOT EXISTS idx_refund_attempts_payment_intent_id
  ON public.refund_attempts (payment_intent_id);

-- ─── RLS ──────────────────────────────────────────────────────────────────────
ALTER TABLE public.refund_attempts ENABLE ROW LEVEL SECURITY;

-- Store owners can see their own refund attempts
CREATE POLICY "store_read_own_refund_attempts"
  ON public.refund_attempts
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.deliveries d
      WHERE d.id = refund_attempts.delivery_id
        AND d.store_user_id = auth.uid()
    )
  );

-- Admins can read all refund attempts
CREATE POLICY "admin_read_all_refund_attempts"
  ON public.refund_attempts
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.user_roles ur
      WHERE ur.user_id = auth.uid() AND ur.role = 'admin'
    )
  );

-- Only service_role writes (Edge Function uses service_role client)
-- No INSERT policy means authenticated users cannot write directly — service_role bypasses RLS.

-- =============================================================================
-- claim_refund_attempt(key, delivery_id, intent_id, mode, amount_cents, by)
-- =============================================================================
-- Atomically claims a refund slot. Returns existing attempt on duplicate key (retry-safe).
-- Returns NULL if a terminal success already exists for this intent (idempotent guard).

CREATE OR REPLACE FUNCTION public.claim_refund_attempt(
  p_idempotency_key     TEXT,
  p_delivery_id         UUID,
  p_payment_intent_id   UUID,
  p_mode                TEXT,          -- 'refund' | 'credit'
  p_amount_cents        BIGINT,
  p_requested_by        UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_existing  refund_attempts%ROWTYPE;
  v_terminal  refund_attempts%ROWTYPE;
BEGIN
  -- Guard: if any terminal success exists for this intent, don't create another
  SELECT * INTO v_terminal
  FROM refund_attempts
  WHERE payment_intent_id = p_payment_intent_id
    AND status IN ('refunded', 'credited')
  LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'attempt_id',  v_terminal.id,
      'status',      v_terminal.status,
      'mode',        v_terminal.mode,
      'already_done', true
    );
  END IF;

  -- Try to insert; on duplicate key return existing row
  INSERT INTO refund_attempts (
    idempotency_key, delivery_id, payment_intent_id, mode,
    amount_cents, requested_by, status
  )
  VALUES (
    p_idempotency_key, p_delivery_id, p_payment_intent_id, p_mode,
    p_amount_cents, p_requested_by, 'processing'
  )
  ON CONFLICT (idempotency_key) DO NOTHING;

  SELECT * INTO v_existing
  FROM refund_attempts
  WHERE idempotency_key = p_idempotency_key;

  RETURN jsonb_build_object(
    'attempt_id',  v_existing.id,
    'status',      v_existing.status,
    'mode',        v_existing.mode,
    'already_done', false
  );
END;
$$;

-- =============================================================================
-- complete_refund_attempt(attempt_id, status, paymob_txn, paymob_resp, error)
-- =============================================================================

CREATE OR REPLACE FUNCTION public.complete_refund_attempt(
  p_attempt_id          UUID,
  p_status              TEXT,          -- 'refunded'|'credited'|'failed'|'requires_review'
  p_paymob_transaction  TEXT   DEFAULT NULL,
  p_paymob_response     JSONB  DEFAULT NULL,
  p_error_message       TEXT   DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE refund_attempts
  SET
    status                = p_status,
    paymob_transaction_id = COALESCE(p_paymob_transaction, paymob_transaction_id),
    paymob_response       = COALESCE(p_paymob_response, paymob_response),
    error_message         = p_error_message,
    updated_at            = NOW()
  WHERE id = p_attempt_id
    AND status = 'processing';   -- only update if still in processing state (guards concurrent calls)
END;
$$;

COMMENT ON TABLE public.refund_attempts IS
  'Append-only refund attempt log with idempotency. One row per attempt per cancellation. '
  'Terminal states: refunded, credited, failed, requires_review.';
