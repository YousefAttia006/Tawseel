-- =============================================================================
-- Migration: FPD-004 — remove unrestricted Store/Driver delivery updates
-- Version  : 20260621020000
-- Forward-only corrective migration.
--
-- Problem: "Stores can update own pending deliveries" allowed a store to UPDATE
-- ANY column of ANY of its delivery rows (no column or status restriction) — a
-- store could rewrite status, rider assignment, payment_status, customer fields,
-- pricing, OTP-linked fields and lifecycle timestamps directly. The driver update
-- policy was similarly broad for non-protected statuses.
--
-- Fix: drop the broad direct-UPDATE policies. All store/driver mutations now flow
-- through authorized SECURITY DEFINER RPCs (which run as owner and bypass RLS):
--   * cancellation                -> cancel_delivery_by_participant (added here)
--   * store pickup-arrival response -> record_store_arrival_response (existing)
--   * store handover confirm        -> confirm_store_handover (existing)
--   * rider lifecycle              -> accept/arrive/verify_otp/complete (existing)
-- Admins retain full access via "Admins can manage all deliveries".
-- =============================================================================

-- 1. Participant cancellation RPC (replaces the client-side direct UPDATE in
--    CancellationDialog). Atomic: status transition + cancellation record +
--    optional penalty compensation in one transaction.
CREATE OR REPLACE FUNCTION public.cancel_delivery_by_participant(
  p_delivery_id UUID,
  p_reason      TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id   UUID := auth.uid();
  v_delivery    RECORD;
  v_role        TEXT;
  v_arrived_at  TIMESTAMPTZ;
  v_wait_min    NUMERIC := 0;
  v_has_penalty BOOLEAN := false;
  v_penalty_to  TEXT    := NULL;
  v_penalty_amt NUMERIC := 0;
BEGIN
  IF v_caller_id IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_authenticated');
  END IF;
  IF p_reason IS NULL OR trim(p_reason) = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'reason_required');
  END IF;

  SELECT id, store_user_id, driver_user_id, status, arrived_pickup_at, updated_at
  INTO   v_delivery
  FROM   deliveries
  WHERE  id = p_delivery_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'not_found');
  END IF;

  IF v_caller_id = v_delivery.store_user_id THEN
    v_role := 'store';
  ELSIF v_caller_id = v_delivery.driver_user_id THEN
    v_role := 'driver';
  ELSE
    RETURN jsonb_build_object('ok', false, 'error', 'not_a_participant');
  END IF;

  -- Idempotent / terminal-state guards
  IF v_delivery.status::text = 'cancelled' THEN
    RETURN jsonb_build_object('ok', true, 'already_cancelled', true);
  END IF;
  IF v_delivery.status::text = 'delivered' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'already_delivered');
  END IF;

  -- Penalty rules (mirror of prior client logic, now server-authoritative):
  -- driver arrived = status arriving_pickup/picked_up; wait measured from arrival.
  IF v_delivery.status::text IN ('arriving_pickup', 'picked_up') THEN
    v_arrived_at := COALESCE(v_delivery.arrived_pickup_at, v_delivery.updated_at);
    v_wait_min   := EXTRACT(EPOCH FROM (NOW() - v_arrived_at)) / 60.0;
    IF v_role = 'store' AND v_wait_min >= 3 THEN
      v_has_penalty := true; v_penalty_to := 'driver';   v_penalty_amt := 10;
    ELSIF v_role = 'driver' THEN
      v_has_penalty := true; v_penalty_to := 'platform'; v_penalty_amt := 10;
    END IF;
  END IF;

  UPDATE deliveries
  SET status = 'cancelled', cancelled_at = NOW(), updated_at = NOW()
  WHERE id = p_delivery_id;

  INSERT INTO cancellations (
    delivery_id, cancelled_by, cancelled_by_role, reason,
    penalty_amount, penalty_to, driver_arrived_at, driver_wait_minutes
  ) VALUES (
    p_delivery_id, v_caller_id, v_role, p_reason,
    v_penalty_amt, v_penalty_to, v_arrived_at, v_wait_min
  );

  -- Store cancelled after driver waited 3+ min: compensate the driver 10 EGP.
  IF v_has_penalty AND v_penalty_to = 'driver' AND v_delivery.driver_user_id IS NOT NULL THEN
    INSERT INTO driver_balance_transactions (driver_user_id, type, amount, delivery_id, description)
    VALUES (v_delivery.driver_user_id, 'cancellation_compensation', 10, p_delivery_id,
            'Cancellation compensation');
    UPDATE driver_profiles
    SET balance = balance + 10, updated_at = NOW()
    WHERE user_id = v_delivery.driver_user_id;
  END IF;

  -- Driver cancelled after arrival: deduct 10 EGP penalty from the driver.
  IF v_has_penalty AND v_role = 'driver' THEN
    INSERT INTO driver_balance_transactions (driver_user_id, type, amount, delivery_id, description)
    VALUES (v_caller_id, 'cancellation_penalty', -10, p_delivery_id,
            'Cancellation penalty');
    UPDATE driver_profiles
    SET balance = balance - 10, updated_at = NOW()
    WHERE user_id = v_caller_id;
  END IF;

  INSERT INTO order_status_history (delivery_id, status, changed_by)
  VALUES (p_delivery_id, 'cancelled', v_caller_id);

  INSERT INTO delivery_events (delivery_id, event_type, actor_id, actor_role, payload)
  VALUES (p_delivery_id, 'participant_cancelled', v_caller_id, v_role,
    jsonb_build_object('reason', p_reason, 'penalty_amount', v_penalty_amt,
                       'penalty_to', v_penalty_to, 'driver_wait_minutes', v_wait_min));

  RETURN jsonb_build_object('ok', true, 'cancelled', true, 'role', v_role,
    'penalty_amount', v_penalty_amt, 'penalty_to', v_penalty_to);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.cancel_delivery_by_participant(UUID, TEXT) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.cancel_delivery_by_participant(UUID, TEXT) TO authenticated;

-- 2. Remove the broad direct-UPDATE policies. Store/driver mutations now go only
--    through the authorized RPCs above (which bypass RLS as SECURITY DEFINER).
DROP POLICY IF EXISTS "Stores can update own pending deliveries" ON public.deliveries;
DROP POLICY IF EXISTS "Drivers can update assigned deliveries"   ON public.deliveries;

COMMENT ON FUNCTION public.cancel_delivery_by_participant(UUID, TEXT) IS
  'FPD-004: store/driver delivery cancellation. Replaces direct client UPDATE of '
  'deliveries.status. Atomic status transition + cancellation record + penalty.';
