-- =============================================================================
-- Migration: Server-authoritative Store arrival response RPC (Group 3 / TA-003)
-- Version  : 20260620260000
-- Depends  : 20260619010000 (delivery_events, arrived_pickup_at column)
--            20260620230000 (store_response CHECK includes 'no_response')
--
-- Confirmed defect:
--   TrackDelivery.tsx wrote directly to deliveries.store_response via the
--   Supabase client, bypassing authorization, event logging, and server
--   timestamp enforcement. The client also decided when to record 'no_response'.
--
-- Fixes:
--   1. record_store_arrival_response RPC — the only authorized write path.
--   2. expire_store_arrival_responses — server-owned timeout path; records
--      'no_response' for deliveries whose response deadline has passed.
-- =============================================================================

-- ── 1. record_store_arrival_response ─────────────────────────────────────────
-- Inputs  : delivery_id, response ('arrived'|'not_arrived'|'order_not_ready')
-- 'no_response' is NOT an allowed caller input — it is only set by the timeout
-- function expire_store_arrival_responses.
CREATE OR REPLACE FUNCTION public.record_store_arrival_response(
  p_delivery_id UUID,
  p_response    TEXT     -- 'arrived' | 'not_arrived' | 'order_not_ready'
)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_store_id UUID := auth.uid();
  v_delivery RECORD;
BEGIN
  -- ── Authentication ───────────────────────────────────────────────────────
  IF v_store_id IS NULL THEN
    RETURN json_build_object('ok', false, 'reason', 'unauthorized');
  END IF;

  -- ── Validate response value ──────────────────────────────────────────────
  -- 'no_response' is reserved for the server timeout path only.
  IF p_response NOT IN ('arrived', 'not_arrived', 'order_not_ready') THEN
    RETURN json_build_object('ok', false, 'reason', 'invalid_response',
      'allowed', ARRAY['arrived', 'not_arrived', 'order_not_ready']);
  END IF;

  -- ── Lock delivery ────────────────────────────────────────────────────────
  SELECT id, store_user_id, driver_user_id, status, store_response,
         arrived_pickup_at, pickup_grace_deadline
  INTO   v_delivery
  FROM   public.deliveries
  WHERE  id = p_delivery_id
  FOR    UPDATE;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'reason', 'not_found');
  END IF;

  -- ── Ownership check: only the Store that owns this delivery ──────────────
  IF v_delivery.store_user_id IS DISTINCT FROM v_store_id THEN
    RETURN json_build_object('ok', false, 'reason', 'not_authorized');
  END IF;

  -- ── State check: Rider must be at the pickup point ───────────────────────
  IF v_delivery.status <> 'arriving_pickup' THEN
    RETURN json_build_object('ok', false, 'reason', 'wrong_state',
      'current_status', v_delivery.status,
      'expected',       'arriving_pickup');
  END IF;

  -- ── Idempotency: first response wins ────────────────────────────────────
  IF v_delivery.store_response IS NOT NULL THEN
    -- Same response → idempotent success
    IF v_delivery.store_response = p_response THEN
      RETURN json_build_object('ok', true, 'reason', 'already_recorded',
        'response', v_delivery.store_response);
    END IF;
    -- Different response → reject overwrite
    RETURN json_build_object('ok', false, 'reason', 'response_already_set',
      'existing_response', v_delivery.store_response);
  END IF;

  -- ── Write with server timestamp ──────────────────────────────────────────
  UPDATE public.deliveries
  SET store_response       = p_response,
      store_response_at    = NOW(),
      -- For 'order_not_ready', record when the delay started for SLA tracking
      store_delay_started_at = CASE WHEN p_response = 'order_not_ready' THEN NOW() ELSE store_delay_started_at END,
      updated_at           = NOW()
  WHERE id = p_delivery_id;

  -- ── Append immutable audit event ─────────────────────────────────────────
  INSERT INTO public.delivery_events (delivery_id, event_type, actor_id, actor_role, payload)
  VALUES (p_delivery_id,
          'store_response_' || p_response,
          v_store_id, 'store',
    jsonb_build_object(
      'response',               p_response,
      'arrived_pickup_at',      v_delivery.arrived_pickup_at,
      'pickup_grace_deadline',  v_delivery.pickup_grace_deadline,
      'response_at',            NOW()
    ));

  RETURN json_build_object('ok', true, 'reason', 'recorded', 'response', p_response);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.record_store_arrival_response(UUID, TEXT) FROM PUBLIC, anon;
GRANT  EXECUTE ON FUNCTION public.record_store_arrival_response(UUID, TEXT) TO authenticated;

-- ── 2. expire_store_arrival_responses (server-owned timeout path) ─────────────
-- Called by pg_cron (or equivalent) to record 'no_response' for deliveries
-- whose 2-minute response window has passed without a Store response.
-- The Store app is NOT responsible for writing 'no_response'.
--
-- Worker rules:
--   * Locks each eligible row with FOR UPDATE SKIP LOCKED (concurrent-safe).
--   * Records 'no_response' only — does NOT punish either party automatically.
--   * Idempotent: already-set store_response is skipped.
--   * Returns count of rows processed.
CREATE OR REPLACE FUNCTION public.expire_store_arrival_responses(
  p_window_seconds INT DEFAULT 120  -- 2-minute response window
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count   INT := 0;
  v_row     RECORD;
BEGIN
  FOR v_row IN
    SELECT id, store_user_id, driver_user_id, arrived_pickup_at
    FROM   public.deliveries
    WHERE  status          = 'arriving_pickup'
      AND  store_response  IS NULL
      AND  arrived_pickup_at IS NOT NULL
      AND  arrived_pickup_at < NOW() - make_interval(secs => p_window_seconds)
    FOR UPDATE SKIP LOCKED
  LOOP
    UPDATE public.deliveries
    SET store_response    = 'no_response',
        store_response_at = NOW(),
        updated_at        = NOW()
    WHERE id = v_row.id
      AND store_response IS NULL;

    -- Only log if we actually wrote it (idempotency safety)
    IF FOUND THEN
      INSERT INTO public.delivery_events (delivery_id, event_type, actor_id, actor_role, payload)
      VALUES (v_row.id, 'store_response_no_response', NULL, 'system',
        jsonb_build_object(
          'reason',             'response_window_expired',
          'window_seconds',     p_window_seconds,
          'arrived_pickup_at',  v_row.arrived_pickup_at,
          'expired_at',         NOW()
        ));
      v_count := v_count + 1;
    END IF;
  END LOOP;

  RETURN v_count;
END;
$$;

-- Only service_role (pg_cron / Edge Functions) may call the timeout worker.
REVOKE EXECUTE ON FUNCTION public.expire_store_arrival_responses(INT) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.expire_store_arrival_responses(INT) TO service_role;

-- =============================================================================
-- SQL test stubs (Docker unavailable — non-executable comments)
-- =============================================================================

-- TEST SUITE: record_store_arrival_response
--
-- Test 1: ownership — non-owner Store → 'not_authorized'
--   AS store_user_b: SELECT record_store_arrival_response($D, 'arrived'); -- 'not_authorized'
--
-- Test 2: wrong state (delivery status = 'finding_driver') → 'wrong_state'
--   SELECT record_store_arrival_response($D, 'arrived'); -- 'wrong_state'
--
-- Test 3: valid first response → 'recorded', delivery.store_response updated
--   SELECT record_store_arrival_response($D, 'arrived'); -- 'ok', 'recorded'
--   SELECT store_response FROM deliveries WHERE id = $D; -- 'arrived'
--
-- Test 4: duplicate same response → idempotent 'already_recorded'
--   SELECT record_store_arrival_response($D, 'arrived'); -- 'ok', 'already_recorded'
--
-- Test 5: overwrite with different response → 'response_already_set'
--   SELECT record_store_arrival_response($D, 'not_arrived'); -- fails, existing='arrived'
--
-- TEST SUITE: expire_store_arrival_responses
--
-- Test 6: delivery with arrived_pickup_at 3 minutes ago, no store_response
--   → function records 'no_response', returns 1
--   UPDATE deliveries SET arrived_pickup_at = NOW() - INTERVAL '3 minutes' WHERE id=$D;
--   SELECT expire_store_arrival_responses(120); -- expected: 1
--   SELECT store_response FROM deliveries WHERE id=$D; -- 'no_response'
--
-- Test 7: same delivery called again → idempotent, returns 0 (already set)
--   SELECT expire_store_arrival_responses(120); -- expected: 0
--
-- Test 8: delivery arrived 1 minute ago → NOT expired yet, returns 0
--   UPDATE deliveries SET arrived_pickup_at = NOW() - INTERVAL '1 minute' WHERE id=$D2;
--   SELECT expire_store_arrival_responses(120); -- expected: 0
