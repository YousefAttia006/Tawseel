-- =============================================================================
-- Migration: Durable per-recipient send records for Admin broadcasts (TW-010)
-- Version  : 20260620220000
-- Depends  : supabase/sql/admin_broadcasts.sql (admin_broadcasts table)
--
-- Adds broadcast_send_records table so every fan-out recipient/channel pair
-- has one UNIQUE durable record. dispatch-broadcasts writes to this table
-- instead of (or in addition to) the lease-only approach.
--
-- State machine: pending → sending → sent | failed | uncertain | requires_review
-- "uncertain" = worker sent but crashed before marking; must NOT blindly resend.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.broadcast_send_records (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  broadcast_id      uuid        NOT NULL,
  recipient_user_id uuid        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  channel           text        NOT NULL DEFAULT 'push',
  status            text        NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','sending','sent','failed','uncertain','requires_review')),
  device_token      text,
  provider_response jsonb,
  claimed_at        timestamptz,
  lease_owner       text,
  sent_at           timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- One durable send record per broadcast × recipient × channel
CREATE UNIQUE INDEX IF NOT EXISTS uq_broadcast_send_records
  ON public.broadcast_send_records (broadcast_id, recipient_user_id, channel);

-- Index for worker queries
CREATE INDEX IF NOT EXISTS idx_broadcast_send_records_status
  ON public.broadcast_send_records (status)
  WHERE status IN ('pending','failed');

ALTER TABLE public.broadcast_send_records ENABLE ROW LEVEL SECURITY;

-- Only service role and admins may write; admins may read
CREATE POLICY "Admins read broadcast send records"
ON public.broadcast_send_records FOR SELECT TO authenticated
USING (public.has_role(auth.uid(), 'admin'::app_role));

-- ─── Helper: claim one pending/failed broadcast send record ──────────────────
CREATE OR REPLACE FUNCTION claim_broadcast_send_record(
  p_lease_owner TEXT
)
RETURNS SETOF public.broadcast_send_records
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.broadcast_send_records
  SET    status     = 'sending',
         claimed_at = NOW(),
         lease_owner = p_lease_owner,
         updated_at  = NOW()
  WHERE  id = (
    SELECT id FROM public.broadcast_send_records
    WHERE  status IN ('pending', 'failed')
    ORDER  BY created_at
    LIMIT  1
    FOR    UPDATE SKIP LOCKED
  )
  RETURNING *;
$$;

GRANT EXECUTE ON FUNCTION claim_broadcast_send_record(TEXT) TO service_role;

-- ─── Helper: mark a broadcast send record terminal ───────────────────────────
CREATE OR REPLACE FUNCTION mark_broadcast_send_record(
  p_id               UUID,
  p_status           TEXT,
  p_provider_response JSONB DEFAULT NULL
)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.broadcast_send_records
  SET    status            = p_status,
         provider_response = COALESCE(p_provider_response, provider_response),
         sent_at           = CASE WHEN p_status = 'sent' THEN NOW() ELSE sent_at END,
         updated_at        = NOW()
  WHERE  id = p_id
    AND  status = 'sending';
$$;

GRANT EXECUTE ON FUNCTION mark_broadcast_send_record(UUID, TEXT, JSONB) TO service_role;

-- ─── Helper: recover stuck (sending) records after lease expiry ──────────────
-- Marks uncertain (not pending) so they are not blindly resent.
CREATE OR REPLACE FUNCTION recover_stuck_broadcast_send_records(
  p_lease_age_minutes INTEGER DEFAULT 5
)
RETURNS INTEGER
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  WITH updated AS (
    UPDATE public.broadcast_send_records
    SET    status     = 'uncertain',
           updated_at = NOW()
    WHERE  status    = 'sending'
      AND  claimed_at < NOW() - (p_lease_age_minutes || ' minutes')::interval
    RETURNING id
  )
  SELECT count(*)::integer FROM updated;
$$;

GRANT EXECUTE ON FUNCTION recover_stuck_broadcast_send_records(INTEGER) TO service_role;

COMMENT ON TABLE public.broadcast_send_records IS
  'One durable send record per Admin broadcast × recipient × channel. '
  'UNIQUE constraint prevents duplicate fan-out. Uncertain = crash-after-send; '
  'requires admin review before retry.';
