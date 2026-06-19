-- =============================================================================
-- Migration: Grace periods + arrived_dropoff_at + in-app appeal RPC
-- Version  : 20260620210000
-- Depends  : 20260619010000 (lifecycle columns), 20260620180000 (geofence RPCs)
--
-- Adds:
--   1. pickup_grace_deadline = arrived_pickup_at + 5 min (set in rider_arrive_pickup)
--   2. arrived_dropoff_at + dropoff_grace_deadline = NOW() + 7 min (rider_arrive_destination)
--   3. submit_earnings_appeal(p_review_id, p_note) — Rider submits in-app appeal
-- =============================================================================

-- ─── 1. rider_arrive_pickup: add pickup_grace_deadline (+5 min) ──────────────
-- Full function re-definition (CREATE OR REPLACE supersedes 20260620180000 version).
-- Only change: SET pickup_grace_deadline = NOW() + INTERVAL '5 minutes'.
CREATE OR REPLACE FUNCTION rider_arrive_pickup(p_delivery_id UUID)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_delivery  RECORD;
  v_chk       JSON;
  v_reason    TEXT;
BEGIN
  IF v_caller_id IS NULL THEN
    RETURN json_build_object('ok', false, 'reason', 'unauthorized');
  END IF;

  SELECT id, driver_user_id, status, pickup_lat, pickup_lng
  INTO   v_delivery
  FROM   deliveries
  WHERE  id = p_delivery_id
  FOR    UPDATE;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'reason', 'not_found');
  END IF;
  IF v_delivery.driver_user_id IS DISTINCT FROM v_caller_id THEN
    RETURN json_build_object('ok', false, 'reason', 'not_assigned');
  END IF;
  IF v_delivery.status NOT IN ('driver_accepted', 'arriving_pickup') THEN
    RETURN json_build_object('ok', false, 'reason', 'wrong_state',
      'current_status', v_delivery.status);
  END IF;
  IF v_delivery.pickup_lat IS NULL OR v_delivery.pickup_lng IS NULL THEN
    RETURN json_build_object('ok', false, 'reason', 'missing_delivery_coordinates');
  END IF;

  v_chk := _check_rider_proximity(v_caller_id, v_delivery.pickup_lat, v_delivery.pickup_lng, 100);
  v_reason := v_chk->>'reason';
  IF v_reason IS NOT NULL THEN
    RETURN json_build_object('ok', false, 'reason', v_reason,
      'distance_m', v_chk->'distance_m', 'threshold_m', v_chk->'threshold_m');
  END IF;

  -- Idempotent: already at/after arrival
  IF v_delivery.status = 'arriving_pickup' THEN
    RETURN json_build_object('ok', true, 'reason', 'already_arrived');
  END IF;

  UPDATE deliveries
  SET    status               = 'arriving_pickup',
         arrived_pickup_at   = NOW(),
         -- Store has 5-minute grace to respond before Admin/late alert fires
         pickup_grace_deadline = NOW() + INTERVAL '5 minutes',
         updated_at          = NOW()
  WHERE  id = p_delivery_id;

  INSERT INTO order_status_history (delivery_id, status, changed_by)
  VALUES (p_delivery_id, 'arriving_pickup', v_caller_id);

  PERFORM append_delivery_event(p_delivery_id, 'arriving_pickup',
    json_build_object('source', 'rider_arrive_pickup',
                      'distance_m', v_chk->'distance_m',
                      'grace_deadline_utc', (NOW() + INTERVAL '5 minutes')::text)::jsonb);

  RETURN json_build_object('ok', true, 'reason', 'arrived',
    'distance_m', v_chk->'distance_m');
END;
$$;

GRANT  EXECUTE ON FUNCTION rider_arrive_pickup(UUID) TO authenticated;
REVOKE EXECUTE ON FUNCTION rider_arrive_pickup(UUID) FROM anon;

-- ─── 2. rider_arrive_destination: add arrived_dropoff_at + grace (+ 7 min) ──
CREATE OR REPLACE FUNCTION rider_arrive_destination(p_delivery_id UUID)
RETURNS JSON
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_id UUID := auth.uid();
  v_delivery  RECORD;
  v_chk       JSON;
  v_reason    TEXT;
BEGIN
  IF v_caller_id IS NULL THEN
    RETURN json_build_object('ok', false, 'reason', 'unauthorized');
  END IF;

  SELECT id, driver_user_id, status, dropoff_lat, dropoff_lng
  INTO   v_delivery
  FROM   deliveries
  WHERE  id = p_delivery_id
  FOR    UPDATE;

  IF NOT FOUND THEN
    RETURN json_build_object('ok', false, 'reason', 'not_found');
  END IF;
  IF v_delivery.driver_user_id IS DISTINCT FROM v_caller_id THEN
    RETURN json_build_object('ok', false, 'reason', 'not_assigned');
  END IF;
  IF v_delivery.status NOT IN ('picked_up', 'en_route') THEN
    RETURN json_build_object('ok', false, 'reason', 'wrong_state',
      'current_status', v_delivery.status);
  END IF;
  IF v_delivery.dropoff_lat IS NULL OR v_delivery.dropoff_lng IS NULL THEN
    RETURN json_build_object('ok', false, 'reason', 'missing_delivery_coordinates');
  END IF;

  v_chk := _check_rider_proximity(v_caller_id, v_delivery.dropoff_lat, v_delivery.dropoff_lng, 200);
  v_reason := v_chk->>'reason';
  IF v_reason IS NOT NULL THEN
    RETURN json_build_object('ok', false, 'reason', v_reason,
      'distance_m', v_chk->'distance_m', 'threshold_m', v_chk->'threshold_m');
  END IF;

  IF v_delivery.status = 'en_route' THEN
    RETURN json_build_object('ok', true, 'reason', 'already_arrived');
  END IF;

  UPDATE deliveries
  SET    status                 = 'en_route',
         arrived_dropoff_at    = NOW(),
         -- Hidden 7-minute grace: completion is expected within this window.
         -- The Rider does not see this timestamp — it is for Admin/late-alert only.
         dropoff_grace_deadline = NOW() + INTERVAL '7 minutes',
         updated_at             = NOW()
  WHERE  id = p_delivery_id;

  INSERT INTO order_status_history (delivery_id, status, changed_by)
  VALUES (p_delivery_id, 'en_route', v_caller_id);

  PERFORM append_delivery_event(p_delivery_id, 'arrived_destination',
    json_build_object('source', 'rider_arrive_destination',
                      'distance_m', v_chk->'distance_m')::jsonb);

  RETURN json_build_object('ok', true, 'reason', 'arrived',
    'distance_m', v_chk->'distance_m');
END;
$$;

GRANT  EXECUTE ON FUNCTION rider_arrive_destination(UUID) TO authenticated;
REVOKE EXECUTE ON FUNCTION rider_arrive_destination(UUID) FROM anon;

-- ─── 3. submit_earnings_appeal ────────────────────────────────────────────────
-- Rider submits an in-app appeal for an earnings review decision.
-- Idempotent: calling again updates the note but does not change status if
-- already resolved. Admin sees the appeal_status flag.
CREATE OR REPLACE FUNCTION submit_earnings_appeal(
  p_review_id UUID,
  p_note      TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_review RECORD;
BEGIN
  SELECT * INTO v_review
  FROM   rider_earnings_review
  WHERE  id = p_review_id
  FOR    UPDATE;

  IF NOT FOUND THEN
    RETURN 'not_found';
  END IF;

  -- Only the assigned Rider can appeal their own review
  IF v_review.driver_user_id IS DISTINCT FROM auth.uid() THEN
    RETURN 'unauthorized';
  END IF;

  -- Cannot appeal an already-resolved review (full/partial/none = decided)
  IF v_review.review_status IN ('approved_full', 'approved_partial', 'approved_none') THEN
    RETURN 'already_resolved';
  END IF;

  -- Cannot appeal if already under active appeal review
  IF v_review.appeal_status = 'reviewed' THEN
    RETURN 'appeal_already_reviewed';
  END IF;

  -- Note must be provided
  IF p_note IS NULL OR length(trim(p_note)) = 0 THEN
    RETURN 'note_required';
  END IF;

  UPDATE rider_earnings_review
  SET    appeal_status = 'requested',
         review_status = 'appealed',
         -- Store appeal note in resolution_notes temporarily (Admin sees it)
         resolution_notes = COALESCE(resolution_notes || E'\n\n[Appeal]: ' || trim(p_note),
                                     '[Appeal]: ' || trim(p_note)),
         updated_at = NOW()
  WHERE  id = p_review_id;

  -- Append immutable event for audit trail
  INSERT INTO delivery_events (delivery_id, event_type, actor_id, actor_role, payload)
  SELECT v_review.delivery_id, 'earnings_appeal_submitted', auth.uid(), 'driver',
         jsonb_build_object('review_id', p_review_id, 'note_length', length(trim(p_note)));

  RETURN 'ok';
END;
$$;

GRANT  EXECUTE ON FUNCTION submit_earnings_appeal(UUID, TEXT) TO authenticated;
REVOKE EXECUTE ON FUNCTION submit_earnings_appeal(UUID, TEXT) FROM anon;

COMMENT ON FUNCTION submit_earnings_appeal(UUID, TEXT) IS
  'Rider submits an in-app appeal for an earnings review. '
  'Idempotent; transitions review_status → appealed, appeal_status → requested.';
