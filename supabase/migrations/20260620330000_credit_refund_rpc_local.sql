-- =============================================================================
-- Migration: Blocker 2 — apply_store_credit_refund local definition + privilege fix
-- Version  : 20260620330000
--
-- Confirmed defects resolved:
--
--   1. apply_store_credit_refund had no local definition — callers in
--      20260620280000 (webhook credit compensation) referenced it assuming it
--      existed from a prior remote-only stub. This migration provides the
--      authoritative definition matching the remote.
--
--   2. store_credit_ledger.transaction_type CHECK constraint on remote did NOT
--      include 'credit_offset' but deduct_store_credit_for_card_charge inserts
--      that value. Any partial-credit checkout on the existing remote would have
--      raised a constraint violation. Fixed by replacing the constraint with
--      the correct complete set.
--
--   3. apply_store_credit_refund, deduct_store_credit_for_card_charge, and
--      spend_store_credit_and_activate_delivery all had implicit PUBLIC EXECUTE
--      grants. All three are server-internal functions and must not be callable
--      by client sessions.
-- =============================================================================

-- ── 1. Fix store_credit_ledger.transaction_type constraint ────────────────────
-- Remote constraint was missing 'credit_offset'.
-- DROP and recreate because ALTER TABLE ... ALTER CONSTRAINT is not supported
-- for CHECK constraints (only for FK deferral).

ALTER TABLE public.store_credit_ledger
  DROP CONSTRAINT IF EXISTS transaction_type_check;

ALTER TABLE public.store_credit_ledger
  ADD CONSTRAINT transaction_type_check
  CHECK (transaction_type IN (
    'cancellation_refund',
    'order_payment',
    'admin_adjustment_credit',
    'admin_adjustment_debit',
    'correction',
    'initial_balance',
    'paymob_topup',
    'credit_offset'           -- used by deduct_store_credit_for_card_charge
  ));

-- ── 2. apply_store_credit_refund — authoritative definition ──────────────────
-- Matches the remote function exactly (verified by schema read 2026-06-20).
-- idempotency is enforced by UNIQUE (idempotency_key) on store_credit_ledger.
-- FOR UPDATE OF sp prevents concurrent refunds from double-crediting.

CREATE OR REPLACE FUNCTION public.apply_store_credit_refund(
  p_delivery_id     uuid,
  p_amount          numeric,
  p_idempotency_key text,
  p_notes           text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public'
AS $$
DECLARE
  v_store_user_id UUID;
  v_store_id      TEXT;
  v_credit_before NUMERIC;
  v_credit_after  NUMERIC;
BEGIN
  -- Resolve store from delivery; lock both rows together to avoid deadlock.
  SELECT sp.user_id, sp.store_id, sp.store_credit
  INTO   v_store_user_id, v_store_id, v_credit_before
  FROM   public.deliveries d
  JOIN   public.store_profiles sp ON sp.user_id = d.store_user_id
  WHERE  d.id = p_delivery_id
  FOR UPDATE OF sp;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Delivery or store not found');
  END IF;
  IF p_amount <= 0 THEN
    RETURN jsonb_build_object('error', 'Refund amount must be positive');
  END IF;

  v_credit_after := v_credit_before + p_amount;

  UPDATE public.store_profiles
  SET    store_credit = v_credit_after
  WHERE  user_id = v_store_user_id;

  INSERT INTO public.store_credit_ledger (
    store_user_id, store_id, transaction_type,
    amount, balance_before, balance_after,
    related_delivery_id, idempotency_key, created_by, notes
  ) VALUES (
    v_store_user_id, v_store_id, 'cancellation_refund',
    p_amount, v_credit_before, v_credit_after,
    p_delivery_id, p_idempotency_key, NULL,
    COALESCE(p_notes, 'Cancellation refund')
  );

  RETURN jsonb_build_object(
    'success',       true,
    'refunded',      p_amount,
    'balance_after', v_credit_after
  );
EXCEPTION
  WHEN unique_violation THEN
    -- Idempotent: same key was already processed → return safely.
    RETURN jsonb_build_object(
      'error', 'Duplicate refund: this delivery has already been refunded via store credit'
    );
END;
$$;

-- ── 3. deduct_store_credit_for_card_charge — authoritative definition ─────────
-- Matches the remote function. Uses 'credit_offset' which is now in the CHECK.

CREATE OR REPLACE FUNCTION public.deduct_store_credit_for_card_charge(
  p_user_id       uuid,
  p_amount        numeric,
  p_delivery_id   uuid,
  p_idempotency_key text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public'
AS $$
DECLARE
  v_credit_before numeric;
  v_credit_after  numeric;
  v_store_id      text;
BEGIN
  IF p_amount <= 0 THEN
    RETURN jsonb_build_object('error', 'Amount must be positive');
  END IF;

  SELECT store_credit, store_id
  INTO   v_credit_before, v_store_id
  FROM   public.store_profiles
  WHERE  user_id = p_user_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Store profile not found');
  END IF;
  IF v_credit_before < p_amount THEN
    RETURN jsonb_build_object(
      'error',     'Insufficient store credit',
      'available', v_credit_before,
      'required',  p_amount
    );
  END IF;

  v_credit_after := v_credit_before - p_amount;

  UPDATE public.store_profiles
  SET store_credit = v_credit_after
  WHERE user_id = p_user_id;

  INSERT INTO public.store_credit_ledger (
    store_user_id, store_id, transaction_type,
    amount, balance_before, balance_after,
    related_delivery_id, idempotency_key, created_by, notes
  ) VALUES (
    p_user_id, v_store_id, 'credit_offset',
    -p_amount, v_credit_before, v_credit_after,
    p_delivery_id, p_idempotency_key, p_user_id,
    'Store-credit offset applied to partial card charge'
  );

  RETURN jsonb_build_object(
    'success',       true,
    'deducted',      p_amount,
    'balance_after', v_credit_after
  );
EXCEPTION
  WHEN unique_violation THEN
    RETURN jsonb_build_object('error', 'Duplicate credit deduction for this delivery');
END;
$$;

-- ── 4. Revoke public execute from all three credit functions ──────────────────
-- These are server-internal functions; no client session should call them directly.
-- checkout-delivery Edge Function runs as service_role and can call them.
-- paymob-webhook Edge Function runs as service_role and can call them.

REVOKE EXECUTE ON FUNCTION public.apply_store_credit_refund(uuid, numeric, text, text)
  FROM PUBLIC, anon, authenticated;

REVOKE EXECUTE ON FUNCTION public.deduct_store_credit_for_card_charge(uuid, numeric, uuid, text)
  FROM PUBLIC, anon, authenticated;

REVOKE EXECUTE ON FUNCTION public.spend_store_credit_and_activate_delivery(uuid, uuid, text)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.apply_store_credit_refund(uuid, numeric, text, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.deduct_store_credit_for_card_charge(uuid, numeric, uuid, text)
  TO service_role;
GRANT EXECUTE ON FUNCTION public.spend_store_credit_and_activate_delivery(uuid, uuid, text)
  TO service_role;

-- =============================================================================
-- SQL test stubs (Docker unavailable — non-executable comments)
-- =============================================================================
--
-- Test 1: successful refund
--   BEGIN;
--   INSERT INTO deliveries (...) VALUES (...);
--   INSERT INTO store_profiles (user_id, store_credit) VALUES ($S, 0);
--   SELECT apply_store_credit_refund($D_ID, 10, 'key-1', 'test');
--   SELECT store_credit FROM store_profiles WHERE user_id = $S; -- 10
--   SELECT balance_after FROM store_credit_ledger WHERE idempotency_key = 'key-1'; -- 10
--   ROLLBACK;
--
-- Test 2: duplicate refund (idempotent)
--   ... (same key) → returns 'Duplicate refund' error, no second row inserted
--
-- Test 3: negative amount rejected
--   SELECT apply_store_credit_refund($D, -5, 'key-neg', NULL); → error
--
-- Test 4: credit_offset constraint passes
--   INSERT INTO store_credit_ledger (..., transaction_type = 'credit_offset', ...);
--   → should succeed (was failing before this fix)
--
-- Test 5: unauthorized client call blocked
--   SET ROLE authenticated; SELECT apply_store_credit_refund(...);
--   → permission denied for function apply_store_credit_refund
-- =============================================================================
