-- =============================================================================
-- FPD-007 drain state machine (DB guarantees) + FPD-008 claim privileges
-- =============================================================================
BEGIN;
SET LOCAL session_replication_role = 'replica'; -- fixtures: bypass FK + triggers

DO $$
DECLARE
  v_del   uuid := gen_random_uuid();
  v_user  uuid := gen_random_uuid();
  v_job   uuid;
  v_claim json;
  v_ok    boolean;
BEGIN
  INSERT INTO notification_jobs (delivery_id, event_type, recipient_user_id,
                                 template_key, language, channel, dedup_key, status)
  VALUES (v_del, 'driver_accepted', v_user, 'order_accepted', 'ar', 'push', 'fpd7-1', 'pending')
  RETURNING id INTO v_job;

  -- T1: no-arg claim transitions exactly this job pending -> sending
  v_claim := claim_notification_job();
  ASSERT (v_claim->>'job_id') = v_job::text, 'T1: claim returns the pending job';
  ASSERT (SELECT status FROM notification_jobs WHERE id = v_job) = 'sending', 'T1: status sending';

  -- T2: marking the claimed (sending) job succeeds and reports exactly one processed
  v_ok := mark_notification_job(v_job, 'sent', 'ref1');
  ASSERT v_ok IS TRUE, 'T2: first mark returns true (one row)';
  ASSERT (SELECT status FROM notification_jobs WHERE id = v_job) = 'sent', 'T2: status sent';

  -- T3: re-marking a non-sending job returns false (cannot double-process)
  v_ok := mark_notification_job(v_job, 'sent', 'ref2');
  ASSERT v_ok IS FALSE, 'T3: second mark returns false';
END $$;

-- T4: claim returns NULL when nothing is claimable
DO $$
DECLARE v_claim json;
BEGIN
  v_claim := claim_notification_job();
  ASSERT v_claim IS NULL, 'T4: no claimable job returns NULL';
END $$;

-- T5/T6: FPD-008 — claim/mark are service_role-only
DO $$
BEGIN
  ASSERT NOT has_function_privilege('authenticated', 'public.claim_notification_job()', 'execute'),
    'T5: authenticated must NOT execute claim_notification_job()';
  ASSERT NOT has_function_privilege('anon', 'public.claim_notification_job()', 'execute'),
    'T5: anon must NOT execute claim_notification_job()';
  ASSERT has_function_privilege('service_role', 'public.claim_notification_job()', 'execute'),
    'T5: service_role CAN execute claim_notification_job()';
  ASSERT NOT has_function_privilege('authenticated', 'public.claim_notification_job(uuid)', 'execute'),
    'T5: authenticated must NOT execute claim_notification_job(uuid)';
  ASSERT NOT has_function_privilege('authenticated', 'public.mark_notification_job(uuid,text,text)', 'execute'),
    'T6: authenticated must NOT execute mark_notification_job';
  ASSERT has_function_privilege('service_role', 'public.mark_notification_job(uuid,text,text)', 'execute'),
    'T6: service_role CAN execute mark_notification_job';
END $$;

ROLLBACK;
