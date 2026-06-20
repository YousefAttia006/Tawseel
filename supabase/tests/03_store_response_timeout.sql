-- =============================================================================
-- Test suite 03: Store-response timeout (expire_store_arrival_responses)
-- =============================================================================
BEGIN;
SET LOCAL session_replication_role = 'replica'; -- bypass FK checks for test fixtures

DO $$
DECLARE
  v_store_id    uuid := gen_random_uuid();
  v_driver_id   uuid := gen_random_uuid();
  v_delivery_id uuid := gen_random_uuid();
  v_count       integer;
BEGIN
  INSERT INTO public.store_profiles (user_id, store_name, store_credit, store_id)
  VALUES (v_store_id, 'Timeout Test Store', 0, 'TTO-001')
  ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO public.deliveries (id, store_user_id, pickup_address, dropoff_address, status,
                                 arrived_pickup_at, store_response)
  VALUES (v_delivery_id, v_store_id, 'P', 'D', 'arriving_pickup',
          now() - INTERVAL '5 minutes',  -- 5 min ago, past 2-min window
          NULL);                          -- no store_response yet

  -- T01: function marks expired delivery as no_response
  v_count := public.expire_store_arrival_responses(120);
  ASSERT v_count >= 1, 'T01: at least one delivery should have been expired';
  ASSERT (SELECT store_response FROM public.deliveries WHERE id = v_delivery_id) = 'no_response',
    'T01: expired delivery must have store_response = no_response';

  -- T02: function is idempotent — second call returns 0 for the same delivery
  v_count := public.expire_store_arrival_responses(120);
  ASSERT (SELECT COUNT(*) FROM public.delivery_events
          WHERE delivery_id = v_delivery_id AND event_type = 'store_response_no_response') = 1,
    'T02: only one no_response event must exist (idempotent)';

  -- T03: within-window delivery NOT expired
  DECLARE v_fresh_id uuid := gen_random_uuid();
  BEGIN
    INSERT INTO public.deliveries (id, store_user_id, pickup_address, dropoff_address, status,
                                   arrived_pickup_at, store_response)
    VALUES (v_fresh_id, v_store_id, 'P', 'D', 'arriving_pickup',
            now() - INTERVAL '1 minute',  -- 1 min ago, within 2-min window
            NULL);
    PERFORM public.expire_store_arrival_responses(120);
    ASSERT (SELECT store_response FROM public.deliveries WHERE id = v_fresh_id) IS NULL,
      'T03: fresh delivery within window must NOT be expired';
  END;

  -- T04: delivery with existing store_response NOT overwritten
  DECLARE v_responded_id uuid := gen_random_uuid();
  BEGIN
    INSERT INTO public.deliveries (id, store_user_id, pickup_address, dropoff_address, status,
                                   arrived_pickup_at, store_response)
    VALUES (v_responded_id, v_store_id, 'P', 'D', 'arriving_pickup',
            now() - INTERVAL '5 minutes',
            'arrived');
    PERFORM public.expire_store_arrival_responses(120);
    ASSERT (SELECT store_response FROM public.deliveries WHERE id = v_responded_id) = 'arrived',
      'T04: existing store_response must not be overwritten';
  END;

END $$;

ROLLBACK;
