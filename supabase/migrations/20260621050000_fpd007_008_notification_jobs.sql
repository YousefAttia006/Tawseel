-- =============================================================================
-- Migration: FPD-007 drain state machine + FPD-008 claim privileges
-- Version  : 20260621050000
-- Forward-only corrective migration.
--
-- FPD-007: mark_notification_job now RETURNS boolean and verifies that EXACTLY
-- one row transitioned out of 'sending'. A worker that did not actually hold the
-- claim (row not 'sending') gets false instead of silently succeeding. Combined
-- with the edge-function changes, this prevents "marked sent while zero sent".
--
-- FPD-008: the zero-argument claim_notification_job() overload was created with a
-- service_role grant but PUBLIC retained the default EXECUTE. Revoke it from
-- PUBLIC/anon/authenticated; grant only service_role. (search_path already set.)
-- =============================================================================

-- ── FPD-007: mark_notification_job returns boolean + exactly-once guard ───────
DROP FUNCTION IF EXISTS public.mark_notification_job(uuid, text, text);
CREATE OR REPLACE FUNCTION public.mark_notification_job(
  p_job_id UUID, p_status TEXT, p_provider_ref TEXT DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_n INT;
BEGIN
  IF p_status NOT IN ('sent','failed','uncertain','requires_review') THEN
    RAISE EXCEPTION 'invalid notification status %', p_status;
  END IF;
  -- Only a job currently 'sending' (i.e. claimed by THIS worker) may transition.
  UPDATE notification_jobs
  SET status = p_status,
      provider_ref = COALESCE(p_provider_ref, provider_ref),
      updated_at = NOW()
  WHERE id = p_job_id AND status = 'sending';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n = 1;   -- exactly one job processed
END;
$$;

REVOKE EXECUTE ON FUNCTION public.mark_notification_job(uuid, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.mark_notification_job(uuid, text, text) TO service_role;

-- ── FPD-008: lock down claim_notification_job() (zero-arg) + (uuid) overload ──
REVOKE EXECUTE ON FUNCTION public.claim_notification_job()      FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.claim_notification_job(uuid)  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.claim_notification_job()      TO service_role;
GRANT  EXECUTE ON FUNCTION public.claim_notification_job(uuid)  TO service_role;
