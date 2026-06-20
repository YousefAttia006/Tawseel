-- =============================================================================
-- Migration: FPD-005 — checkout / Paymob intention idempotency
-- Version  : 20260621030000
-- Forward-only corrective migration.
--
-- Problem: checkout-delivery only short-circuited on 'paid_by_credit'. A retry
-- (or a concurrent request) with the same idempotency_key while the attempt was
-- still card-pending would run planCheckout again and create a SECOND Paymob
-- intention — violating "one idempotency key -> one delivery -> one intention".
--
-- Fix: add a locked 'creating_intent' state and persist the issued intention so:
--   * the first caller atomically claims intent creation (started -> creating_intent)
--   * a concurrent caller sees 'creating_intent' and is told to retry (no 2nd intent)
--   * once 'card_pending', any retry returns the SAME stored client_secret/checkout
--   * terminal states (paid_by_credit/compensated/failed/requires_review) return as-is
-- =============================================================================

-- 1. Persist the issued card intention so retries can return the same one.
ALTER TABLE public.checkout_attempts
  ADD COLUMN IF NOT EXISTS card_client_secret text,
  ADD COLUMN IF NOT EXISTS card_checkout_url   text,
  ADD COLUMN IF NOT EXISTS card_public_key     text;

-- 2. Allow the new locked state.
ALTER TABLE public.checkout_attempts DROP CONSTRAINT IF EXISTS checkout_attempts_status_check;
ALTER TABLE public.checkout_attempts ADD CONSTRAINT checkout_attempts_status_check
  CHECK (status IN ('started','creating_intent','card_pending',
                    'paid_by_credit','failed','compensated','requires_review'));

-- 3. Atomic claim of card-intent creation. FOR UPDATE serializes concurrent
--    callers; the state itself is the cross-request lock once committed.
CREATE OR REPLACE FUNCTION public.claim_checkout_card_intent(p_attempt_id uuid)
RETURNS json
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v checkout_attempts%ROWTYPE;
BEGIN
  SELECT * INTO v FROM checkout_attempts WHERE id = p_attempt_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN json_build_object('action', 'not_found');
  END IF;

  IF v.status = 'card_pending' THEN
    RETURN json_build_object('action', 'return_existing',
      'delivery_id', v.delivery_id, 'payment_intent_id', v.payment_intent_id,
      'branch', v.branch, 'store_total_amount', v.store_total_amount,
      'credit_applied', v.credit_applied, 'card_amount', v.card_amount,
      'client_secret', v.card_client_secret, 'checkout_url', v.card_checkout_url,
      'public_key', v.card_public_key);
  ELSIF v.status IN ('paid_by_credit','compensated','failed','requires_review') THEN
    RETURN json_build_object('action', 'terminal', 'status', v.status,
      'delivery_id', v.delivery_id);
  ELSIF v.status = 'creating_intent' THEN
    -- Another worker holds the claim; caller must retry, not create a 2nd intent.
    RETURN json_build_object('action', 'in_progress');
  ELSE
    -- 'started' -> claim it.
    UPDATE checkout_attempts SET status = 'creating_intent', updated_at = NOW()
    WHERE id = p_attempt_id;
    RETURN json_build_object('action', 'create');
  END IF;
END;
$$;

-- 4. Record the issued intention and move to card_pending (single source of truth
--    for subsequent idempotent retries).
CREATE OR REPLACE FUNCTION public.record_checkout_card_intent(
  p_attempt_id     uuid,
  p_delivery_id    uuid,
  p_branch         text,
  p_store_total    numeric,
  p_credit_applied numeric,
  p_card_amount    numeric,
  p_payment_intent uuid,
  p_client_secret  text,
  p_checkout_url   text,
  p_public_key     text
)
RETURNS void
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
      card_client_secret = p_client_secret,
      card_checkout_url  = p_checkout_url,
      card_public_key    = p_public_key,
      status             = 'card_pending',
      updated_at         = NOW()
  WHERE id = p_attempt_id AND status = 'creating_intent';
END;
$$;

-- 5. Release the claim when intention creation fails: back to 'started' so the
--    same key can be retried, or to a terminal status (e.g. 'compensated').
CREATE OR REPLACE FUNCTION public.release_checkout_card_intent(
  p_attempt_id uuid,
  p_status     text DEFAULT 'started'
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_status NOT IN ('started','failed','compensated','requires_review') THEN
    RAISE EXCEPTION 'invalid release status %', p_status;
  END IF;
  UPDATE checkout_attempts SET status = p_status, updated_at = NOW()
  WHERE id = p_attempt_id AND status = 'creating_intent';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.claim_checkout_card_intent(uuid)            FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.record_checkout_card_intent(uuid,uuid,text,numeric,numeric,numeric,uuid,text,text,text)
  FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.release_checkout_card_intent(uuid,text)     FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.claim_checkout_card_intent(uuid)            TO service_role;
GRANT  EXECUTE ON FUNCTION public.record_checkout_card_intent(uuid,uuid,text,numeric,numeric,numeric,uuid,text,text,text)
  TO service_role;
GRANT  EXECUTE ON FUNCTION public.release_checkout_card_intent(uuid,text)     TO service_role;
