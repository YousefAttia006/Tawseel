-- =============================================================================
-- Migration: Notification privilege tightening (Group 6 / TA-006)
-- Version  : 20260620290000
-- Depends  : 20260619010000 (append_delivery_event — already has wrong grant)
--            20260620200000 (notification_jobs, enqueue_notification_job)
--
-- Confirmed defects:
--   1. append_delivery_event had GRANT EXECUTE TO authenticated — any logged-in
--      client could insert trusted lifecycle events, fabricating state transitions.
--   2. enqueue_notification_job had no explicit REVOKE — PostgreSQL default grants
--      EXECUTE to PUBLIC on new functions, making it callable by anyone.
--   3. Notification jobs could be claimed/marked by authenticated clients,
--      allowing fabricated 'sent' statuses.
--
-- Fixes:
--   All internal-only functions: REVOKE from PUBLIC/anon/authenticated.
--   append_delivery_event: no public grant — SECURITY DEFINER callers own it internally.
--   enqueue_notification_job: service_role only (called by trigger internally).
--   claim/mark/recover notification jobs: service_role only (workers).
-- =============================================================================

-- ── append_delivery_event — already revoked in 20260620240000 ────────────────
-- Re-stated here explicitly in case migrations run out of order.
REVOKE EXECUTE ON FUNCTION public.append_delivery_event(uuid, text, jsonb)
  FROM PUBLIC, anon, authenticated;

-- ── enqueue_notification_job ─────────────────────────────────────────────────
-- Called only by _trg_enqueue_notification trigger (SECURITY DEFINER owns it).
REVOKE EXECUTE ON FUNCTION public.enqueue_notification_job(UUID, TEXT, UUID)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.enqueue_notification_job(UUID, TEXT, UUID)
  TO service_role;

-- ── _trg_enqueue_notification (trigger function) ─────────────────────────────
REVOKE EXECUTE ON FUNCTION public._trg_enqueue_notification()
  FROM PUBLIC, anon, authenticated;

-- ── claim_notification_job ───────────────────────────────────────────────────
REVOKE EXECUTE ON FUNCTION public.claim_notification_job(UUID)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.claim_notification_job(UUID) TO service_role;

-- ── mark_notification_job ────────────────────────────────────────────────────
REVOKE EXECUTE ON FUNCTION public.mark_notification_job(UUID, TEXT, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.mark_notification_job(UUID, TEXT, TEXT) TO service_role;

-- ── recover_stuck_notification_jobs ──────────────────────────────────────────
REVOKE EXECUTE ON FUNCTION public.recover_stuck_notification_jobs(INT)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.recover_stuck_notification_jobs(INT) TO service_role;

-- ── expire_store_arrival_responses ───────────────────────────────────────────
-- Already service_role only from 20260620260000; re-state for clarity.
REVOKE EXECUTE ON FUNCTION public.expire_store_arrival_responses(INT)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.expire_store_arrival_responses(INT) TO service_role;

-- ── RLS: notification_jobs ───────────────────────────────────────────────────
-- Recipients can read their own jobs but cannot INSERT, UPDATE, or DELETE.
-- The select policy already exists from 20260620200000.
REVOKE INSERT, UPDATE, DELETE ON public.notification_jobs FROM authenticated, anon;

-- ── RLS: broadcast_send_records ──────────────────────────────────────────────
REVOKE INSERT, UPDATE, DELETE ON public.broadcast_send_records FROM authenticated, anon;

-- =============================================================================
-- drain_pending_notification_jobs — service_role worker to drain all pending jobs
-- Called by pg_cron every minute to ensure lifecycle notifications are delivered
-- even if the send-delivery-notification Edge Function was not triggered per-event.
-- =============================================================================
CREATE OR REPLACE FUNCTION public.drain_pending_notification_jobs(
  p_limit INT DEFAULT 100
)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count INT := 0;
  v_job   RECORD;
BEGIN
  -- Select jobs that are overdue for sending (older than 30 seconds and still pending)
  FOR v_job IN
    SELECT id FROM notification_jobs
    WHERE status IN ('pending', 'failed')
      AND created_at < NOW() - INTERVAL '30 seconds'
    ORDER BY created_at
    LIMIT p_limit
    FOR UPDATE SKIP LOCKED
  LOOP
    -- Mark claiming (pending → sending). Actual send is done by Edge Function.
    -- This function records which jobs need attention; a pg_cron job calls
    -- send-delivery-notification for each via job_id.
    UPDATE notification_jobs
    SET status = 'sending', attempt_count = attempt_count + 1, updated_at = NOW()
    WHERE id = v_job.id AND status IN ('pending', 'failed');
    IF FOUND THEN v_count := v_count + 1; END IF;
  END LOOP;
  RETURN v_count;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.drain_pending_notification_jobs(INT)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.drain_pending_notification_jobs(INT) TO service_role;

-- =============================================================================
-- SQL test stubs (Docker unavailable — non-executable comments)
-- =============================================================================

-- TEST SUITE: privilege enforcement
--
-- Test 1: authenticated Store cannot call append_delivery_event
--   AS authenticated_store_user:
--   SELECT append_delivery_event($D, 'fake_delivered', '{}'); -- PERMISSION DENIED
--
-- Test 2: authenticated Rider cannot call append_delivery_event
--   AS authenticated_driver_user:
--   SELECT append_delivery_event($D, 'fake_delivered', '{}'); -- PERMISSION DENIED
--
-- Test 3: authenticated user cannot enqueue notification job
--   SELECT enqueue_notification_job($D, 'fake_event', NULL); -- PERMISSION DENIED
--
-- Test 4: authenticated user cannot claim notification job
--   SELECT claim_notification_job($J); -- PERMISSION DENIED
--
-- Test 5: authenticated user cannot mark notification job
--   SELECT mark_notification_job($J, 'sent', null); -- PERMISSION DENIED
--
-- Test 6: authenticated user cannot mutate broadcast_send_records
--   INSERT INTO broadcast_send_records (...) VALUES (...); -- PERMISSION DENIED
--
-- Test 7: service_role CAN call all of the above successfully
