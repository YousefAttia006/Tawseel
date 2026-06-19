-- =============================================================================
-- Migration: Atomic job claiming for scheduled notifications
-- Version  : 20260620120000
-- Status   : MANUAL APPLY REQUIRED
-- =============================================================================
--
-- Replaces the select→process→update race condition in process-scheduled-notifications
-- and dispatch-broadcasts with atomic claiming via UPDATE WHERE status = 'pending'.
--
-- Adds to notification_campaigns:
--   - processing_since: timestamp when job was claimed
--   - lease_owner: Edge Function invocation ID holding the lease
--   - attempt_count: total processing attempts
--   - lease_timeout_s: how long a lease is valid before recovery
--
-- Adds to admin_broadcasts:
--   - processing_since
--   - lease_owner
--   - attempt_count
--
-- RPCs:
--   claim_notification_campaigns(p_lease_owner, p_limit) → claimed IDs
--   complete_notification_campaign(p_id, p_next_send_at, p_sent_count)
--   fail_notification_campaign(p_id, p_error)
--   recover_expired_notification_leases()
--
--   claim_admin_broadcasts(p_lease_owner, p_limit) → claimed IDs
--   complete_admin_broadcast(p_id, p_sent_count)
--   fail_admin_broadcast(p_id, p_error)
--   recover_expired_broadcast_leases()
-- =============================================================================

-- ─── 1. notification_campaigns additions ─────────────────────────────────────

ALTER TABLE public.notification_campaigns
  ADD COLUMN IF NOT EXISTS processing_since  TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS lease_owner       TEXT        NULL,
  ADD COLUMN IF NOT EXISTS attempt_count     INTEGER     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS lease_timeout_s   INTEGER     NOT NULL DEFAULT 120;

-- ─── 2. admin_broadcasts additions ───────────────────────────────────────────

ALTER TABLE public.admin_broadcasts
  ADD COLUMN IF NOT EXISTS processing_since  TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS lease_owner       TEXT        NULL,
  ADD COLUMN IF NOT EXISTS attempt_count     INTEGER     NOT NULL DEFAULT 0;

-- ─── 3. claim_notification_campaigns ─────────────────────────────────────────

CREATE OR REPLACE FUNCTION claim_notification_campaigns(
  p_lease_owner TEXT,
  p_limit       INTEGER DEFAULT 10
)
RETURNS TABLE (id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN QUERY
  WITH candidates AS (
    SELECT nc.id
    FROM   notification_campaigns nc
    WHERE  nc.status IN ('scheduled', 'recurring')
      AND  (
             (nc.status = 'scheduled' AND nc.scheduled_for <= NOW())
          OR (nc.status = 'recurring'  AND nc.next_send_at  <= NOW())
           )
      AND  (nc.processing_since IS NULL
         OR nc.processing_since < NOW() - (nc.lease_timeout_s * INTERVAL '1 second'))
    ORDER  BY nc.scheduled_for ASC NULLS LAST
    LIMIT  p_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE notification_campaigns nc
  SET    processing_since = NOW(),
         lease_owner      = p_lease_owner,
         attempt_count    = attempt_count + 1
  FROM   candidates
  WHERE  nc.id = candidates.id
  RETURNING nc.id;
END;
$$;

REVOKE EXECUTE ON FUNCTION claim_notification_campaigns(TEXT, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION claim_notification_campaigns(TEXT, INTEGER)
  TO service_role;

-- ─── 4. complete_notification_campaign ───────────────────────────────────────

CREATE OR REPLACE FUNCTION complete_notification_campaign(
  p_id           UUID,
  p_is_recurring BOOLEAN,
  p_next_send_at TIMESTAMPTZ DEFAULT NULL,
  p_sent_count   INTEGER     DEFAULT 0
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE notification_campaigns
  SET    status           = CASE WHEN p_is_recurring AND p_next_send_at IS NOT NULL
                                 THEN 'recurring' ELSE 'sent' END,
         processing_since = NULL,
         lease_owner      = NULL,
         last_sent_at     = NOW(),
         next_send_at     = CASE WHEN p_is_recurring THEN p_next_send_at ELSE NULL END,
         sent_count       = COALESCE(sent_count, 0) + p_sent_count,
         total_sends      = COALESCE(total_sends, 0) + 1,
         updated_at       = NOW()
  WHERE  id = p_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION complete_notification_campaign(UUID, BOOLEAN, TIMESTAMPTZ, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION complete_notification_campaign(UUID, BOOLEAN, TIMESTAMPTZ, INTEGER)
  TO service_role;

-- ─── 5. fail_notification_campaign ───────────────────────────────────────────

CREATE OR REPLACE FUNCTION fail_notification_campaign(
  p_id    UUID,
  p_error TEXT DEFAULT ''
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE notification_campaigns
  SET    status           = 'failed',
         processing_since = NULL,
         lease_owner      = NULL,
         updated_at       = NOW()
  WHERE  id = p_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION fail_notification_campaign(UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION fail_notification_campaign(UUID, TEXT)
  TO service_role;

-- ─── 6. recover_expired_notification_leases ──────────────────────────────────
-- Reset stale processing_since rows back to original status so they can be
-- re-claimed. Called at the start of each worker invocation.

CREATE OR REPLACE FUNCTION recover_expired_notification_leases()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count INTEGER;
BEGIN
  WITH recovered AS (
    UPDATE notification_campaigns
    SET    processing_since = NULL,
           lease_owner      = NULL
    WHERE  processing_since IS NOT NULL
      AND  processing_since < NOW() - (lease_timeout_s * INTERVAL '1 second')
    RETURNING id
  )
  SELECT COUNT(*) INTO v_count FROM recovered;
  RETURN v_count;
END;
$$;

REVOKE EXECUTE ON FUNCTION recover_expired_notification_leases()
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION recover_expired_notification_leases()
  TO service_role;

-- ─── 7. claim_admin_broadcasts ───────────────────────────────────────────────

CREATE OR REPLACE FUNCTION claim_admin_broadcasts(
  p_lease_owner TEXT,
  p_limit       INTEGER DEFAULT 10
)
RETURNS TABLE (id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  RETURN QUERY
  WITH candidates AS (
    SELECT ab.id
    FROM   admin_broadcasts ab
    WHERE  ab.status = 'pending'
      AND  (ab.send_at IS NULL OR ab.send_at <= NOW())
      AND  (ab.processing_since IS NULL
         OR ab.processing_since < NOW() - INTERVAL '120 seconds')
    ORDER  BY ab.send_at ASC NULLS FIRST
    LIMIT  p_limit
    FOR UPDATE SKIP LOCKED
  )
  UPDATE admin_broadcasts ab
  SET    processing_since = NOW(),
         lease_owner      = p_lease_owner,
         attempt_count    = attempt_count + 1
  FROM   candidates
  WHERE  ab.id = candidates.id
  RETURNING ab.id;
END;
$$;

REVOKE EXECUTE ON FUNCTION claim_admin_broadcasts(TEXT, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION claim_admin_broadcasts(TEXT, INTEGER)
  TO service_role;

-- ─── 8. complete_admin_broadcast / fail_admin_broadcast ──────────────────────

CREATE OR REPLACE FUNCTION complete_admin_broadcast(
  p_id         UUID,
  p_sent_count INTEGER DEFAULT 0
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE admin_broadcasts
  SET    status           = 'sent',
         processing_since = NULL,
         lease_owner      = NULL,
         sent_at          = NOW(),
         updated_at       = NOW()
  WHERE  id = p_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION complete_admin_broadcast(UUID, INTEGER)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION complete_admin_broadcast(UUID, INTEGER)
  TO service_role;

CREATE OR REPLACE FUNCTION fail_admin_broadcast(p_id UUID, p_error TEXT DEFAULT '')
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE admin_broadcasts
  SET    status           = 'failed',
         processing_since = NULL,
         lease_owner      = NULL,
         sent_at          = NOW(),
         updated_at       = NOW()
  WHERE  id = p_id;
END;
$$;

REVOKE EXECUTE ON FUNCTION fail_admin_broadcast(UUID, TEXT)
  FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION fail_admin_broadcast(UUID, TEXT)
  TO service_role;

COMMENT ON FUNCTION claim_notification_campaigns(TEXT, INTEGER) IS
  'Atomically claims pending notification campaigns using FOR UPDATE SKIP LOCKED. '
  'Expired leases are recoverable. Two workers cannot claim the same job.';

COMMENT ON FUNCTION claim_admin_broadcasts(TEXT, INTEGER) IS
  'Atomically claims pending admin broadcasts using FOR UPDATE SKIP LOCKED. '
  'Two workers cannot claim the same broadcast.';
