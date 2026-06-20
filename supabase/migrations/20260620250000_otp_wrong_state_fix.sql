-- =============================================================================
-- Migration: Fix verify_pickup_otp wrong-state success bug (TA-002 / Group 2)
-- Version  : 20260620250000
-- Depends  : 20260618120000 (pickup OTP hardening)
--
-- Confirmed defect:
--   The original function advanced to 'picked_up' with WHERE status='arriving_pickup',
--   but then UNCONDITIONALLY deleted the OTP and returned 'ok' even when the
--   UPDATE affected 0 rows (wrong state). The valid OTP was destroyed and the
--   caller received false success.
--
-- Fix:
--   1. Check auth.uid() is not null first.
--   2. Lock and load the delivery row BEFORE checking the OTP — verify state
--      first so a wrong-state call never touches the OTP record at all.
--   3. Check OTP validity (code, expiry, attempts) only after state guard passes.
--   4. Execute the state UPDATE with RETURNING to confirm exactly 1 row changed.
--   5. Only delete (invalidate) the OTP AFTER confirming the state transition.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.verify_pickup_otp(p_delivery_id uuid, p_otp_code text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_delivery  RECORD;
  v_otp_row   RECORD;
  v_updated   INT;
BEGIN
  -- ── 1. Authentication ────────────────────────────────────────────────────
  IF v_caller_id IS NULL THEN
    RETURN 'unauthorized';
  END IF;

  -- ── 2. Lock delivery first — state check before OTP check ───────────────
  -- If state is wrong, the valid OTP is preserved and attempt count is NOT
  -- incremented. Customer data is NOT revealed.
  SELECT id, driver_user_id, status INTO v_delivery
  FROM public.deliveries
  WHERE id = p_delivery_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  -- ── 3. Verify assigned Rider ─────────────────────────────────────────────
  IF v_delivery.driver_user_id IS DISTINCT FROM v_caller_id THEN
    RETURN 'unauthorized';
  END IF;

  -- ── 4. State guard ───────────────────────────────────────────────────────
  -- Return wrong_state WITHOUT touching the OTP so it remains usable.
  IF v_delivery.status <> 'arriving_pickup' THEN
    RETURN 'wrong_state';
  END IF;

  -- ── 5. Load and lock OTP record ──────────────────────────────────────────
  SELECT * INTO v_otp_row
  FROM public.delivery_otps
  WHERE delivery_id = p_delivery_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  -- ── 6. Verify OTP is bound to this Rider ────────────────────────────────
  IF v_otp_row.driver_user_id IS DISTINCT FROM v_caller_id THEN
    RETURN 'unauthorized';
  END IF;

  -- ── 7. Expiry check ──────────────────────────────────────────────────────
  IF v_otp_row.expires_at < NOW() THEN
    RETURN 'expired';
  END IF;

  -- ── 8. Attempt limit check ───────────────────────────────────────────────
  IF v_otp_row.attempt_count >= 5 THEN
    RETURN 'locked';
  END IF;

  -- ── 9. Code comparison ───────────────────────────────────────────────────
  IF trim(v_otp_row.otp_code) <> trim(p_otp_code) THEN
    -- Wrong code: increment attempt count but keep OTP alive.
    UPDATE public.delivery_otps
    SET attempt_count = attempt_count + 1
    WHERE delivery_id = p_delivery_id;
    RETURN 'wrong_code';
  END IF;

  -- ── 10. Execute state transition with RETURNING ──────────────────────────
  -- The WHERE clause still enforces state; RETURNING proves 1 row changed.
  UPDATE public.deliveries
  SET status                  = 'picked_up',
      picked_up_at            = NOW(),
      store_confirmed_handover = true,
      updated_at              = NOW()
  WHERE id = p_delivery_id
    AND status = 'arriving_pickup'
  ;
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  -- ── 11. Safety check: exactly 1 row must have changed ───────────────────
  IF v_updated <> 1 THEN
    -- Concurrent transition changed state between our delivery lock read
    -- and the UPDATE. OTP is preserved; report as wrong_state.
    RETURN 'wrong_state';
  END IF;

  -- ── 12. Only now invalidate the OTP ──────────────────────────────────────
  DELETE FROM public.delivery_otps WHERE delivery_id = p_delivery_id;

  -- ── 13. Append lifecycle event ────────────────────────────────────────────
  INSERT INTO public.order_status_history (delivery_id, status, changed_by)
  VALUES (p_delivery_id, 'picked_up', v_caller_id);

  INSERT INTO public.delivery_events (delivery_id, event_type, actor_id, actor_role, payload)
  VALUES (p_delivery_id, 'picked_up', v_caller_id, 'driver',
    jsonb_build_object('otp_verified', true));

  RETURN 'ok';
END;
$$;

REVOKE EXECUTE ON FUNCTION public.verify_pickup_otp(uuid, text) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.verify_pickup_otp(uuid, text) TO authenticated;

-- =============================================================================
-- SQL test stubs for verify_pickup_otp (Docker unavailable — non-executable)
-- These are written as comments so they can be run when local Supabase is set up.
-- =============================================================================

-- TEST SUITE: verify_pickup_otp correctness
--
-- Fixture: delivery_id = $D, driver_id = $R, OTP = '123456', status = arriving_pickup
--
-- Test 1: valid OTP, correct state → 'ok', delivery.status = 'picked_up', OTP deleted
--   SELECT verify_pickup_otp($D, '123456');     -- expected: 'ok'
--   SELECT status FROM deliveries WHERE id = $D; -- expected: 'picked_up'
--   SELECT COUNT(*) FROM delivery_otps WHERE delivery_id = $D; -- expected: 0
--
-- Test 2: wrong state (status = 'en_route', not 'arriving_pickup') → 'wrong_state', OTP preserved
--   UPDATE deliveries SET status = 'en_route' WHERE id = $D;
--   SELECT verify_pickup_otp($D, '123456');     -- expected: 'wrong_state'
--   SELECT COUNT(*) FROM delivery_otps WHERE delivery_id = $D; -- expected: 1 (OTP still alive)
--
-- Test 3: wrong Rider (different auth.uid) → 'unauthorized', OTP preserved, attempt_count unchanged
--
-- Test 4: expired OTP → 'expired', attempt_count unchanged
--   UPDATE delivery_otps SET expires_at = NOW() - INTERVAL '1 second' WHERE delivery_id = $D;
--   SELECT verify_pickup_otp($D, '123456');     -- expected: 'expired'
--
-- Test 5: attempt limit (attempt_count >= 5) → 'locked'
--   UPDATE delivery_otps SET attempt_count = 5 WHERE delivery_id = $D;
--   SELECT verify_pickup_otp($D, '123456');     -- expected: 'locked'
--
-- Test 6: OTP after rotation (old code) → 'wrong_code', attempt_count +1
--   SELECT verify_pickup_otp($D, '000000');     -- expected: 'wrong_code'
--   SELECT attempt_count FROM delivery_otps WHERE delivery_id = $D; -- expected: +1
--
-- Test 7: reassigned Rider (driver_user_id changed) → 'unauthorized'
--
-- Test 8: duplicate submission — second call after 'ok' → delivery not found (OTP deleted)
--   SELECT verify_pickup_otp($D, '123456');     -- expected: 'not_found' (OTP gone, delivery now picked_up)
