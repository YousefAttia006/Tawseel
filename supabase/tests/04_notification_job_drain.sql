-- =============================================================================
-- Test suite 04: Notification job claiming and drain idempotency
-- =============================================================================
BEGIN;
SET LOCAL session_replication_role = 'replica'; -- bypass FK checks for test fixtures

DO $$
DECLARE
  v_store_id    uuid := gen_random_uuid();
  v_delivery_id uuid := gen_random_uuid();
  v_user_id     uuid := gen_random_uuid();
  v_job1        uuid;
  v_job2        uuid;
  v_claimed     jsonb;
BEGIN
  INSERT INTO public.store_profiles (user_id, store_name, store_credit, store_id)
  VALUES (v_store_id, 'Notif Test Store', 0, 'NTF-001') ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO public.deliveries (id, store_user_id, pickup_address, dropoff_address, status)
  VALUES (v_delivery_id, v_store_id, 'P', 'D', 'finding_driver');

  -- Insert two pending notification jobs
  INSERT INTO public.notification_jobs (delivery_id, event_type, recipient_user_id, template_key, language, channel, dedup_key, status)
  VALUES (v_delivery_id, 'driver_accepted', v_user_id, 'order_accepted', 'ar', 'push', 'dedup-test-001', 'pending')
  RETURNING id INTO v_job1;

  INSERT INTO public.notification_jobs (delivery_id, event_type, recipient_user_id, template_key, language, channel, dedup_key, status)
  VALUES (v_delivery_id, 'driver_accepted', v_user_id, 'order_accepted', 'en', 'push', 'dedup-test-002', 'pending')
  RETURNING id INTO v_job2;

  -- T01: claim_notification_job atomically claims one job
  v_claimed := public.claim_notification_job();
  ASSERT v_claimed IS NOT NULL, 'T01: must claim a job';
  ASSERT (v_claimed->>'job_id') IS NOT NULL, 'T01: claimed job must have job_id';
  -- Claimed job is now 'sending'
  ASSERT (SELECT status FROM public.notification_jobs WHERE id = (v_claimed->>'job_id')::uuid) = 'sending',
    'T01: claimed job status must be sending';

  -- T02: duplicate dedup_key job cannot be claimed a second time for same key
  INSERT INTO public.notification_jobs (delivery_id, event_type, recipient_user_id, template_key, language, channel, dedup_key, status)
  VALUES (v_delivery_id, 'driver_accepted', v_user_id, 'order_accepted', 'ar', 'push', 'dedup-test-001', 'pending')
  ON CONFLICT (dedup_key) DO NOTHING;
  -- Duplicate should be silently ignored
  ASSERT (SELECT COUNT(*) FROM public.notification_jobs WHERE dedup_key = 'dedup-test-001') = 1,
    'T02: duplicate dedup_key must not insert a second row';

  -- T03: mark_notification_job transitions status correctly
  PERFORM public.mark_notification_job((v_claimed->>'job_id')::uuid, 'sent', 'fcm-msg-id-abc');
  ASSERT (SELECT status FROM public.notification_jobs WHERE id = (v_claimed->>'job_id')::uuid) = 'sent',
    'T03: mark_notification_job must set status sent';

  -- T04: drain_pending_notification_jobs claims remaining pending jobs
  -- Backdate so jobs appear >30s old (drain skips brand-new jobs)
  UPDATE public.notification_jobs SET created_at = now() - interval '60 seconds' WHERE status = 'pending';

  DECLARE v_drain_count integer;
  BEGIN
    v_drain_count := public.drain_pending_notification_jobs(10);
    ASSERT v_drain_count >= 1, 'T04: drain must claim at least 1 remaining job';
  END;

END $$;

ROLLBACK;
