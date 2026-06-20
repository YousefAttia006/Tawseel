-- =============================================================================
-- Migration: FPD-010 — durable per-recipient records for scheduled campaigns
-- Version  : 20260621060000
-- Forward-only corrective migration.
--
-- admin_broadcasts already have broadcast_send_records (durable per-recipient).
-- Scheduled notification_campaigns had NO per-recipient durability — a worker
-- crash mid-fan-out could silently drop or (worse) blindly resend. Add a mirror
-- table + recovery RPC so the campaign dispatcher can:
--   * insert one record per recipient (ON CONFLICT DO NOTHING — no duplicates)
--   * atomically claim 'pending' -> 'sending' before sending
--   * mark 'sent' on success, 'uncertain' on ambiguous provider outcome
--   * NEVER auto-resend 'uncertain'/'sent' (only 'pending' is claimable)
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.campaign_send_records (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id       uuid        NOT NULL REFERENCES public.notification_campaigns(id) ON DELETE CASCADE,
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
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_campaign_send_records UNIQUE (campaign_id, recipient_user_id, channel)
);

CREATE INDEX IF NOT EXISTS idx_campaign_send_records_status
  ON public.campaign_send_records (status) WHERE status IN ('pending','failed');

ALTER TABLE public.campaign_send_records ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins read campaign send records" ON public.campaign_send_records;
CREATE POLICY "Admins read campaign send records"
ON public.campaign_send_records FOR SELECT TO authenticated
USING (public.has_role(auth.uid(), 'admin'::app_role));

REVOKE INSERT, UPDATE, DELETE ON public.campaign_send_records FROM authenticated, anon;

-- Reclaim records stuck in 'sending' past the lease age (worker crash) so they
-- are reconciled to 'uncertain' — NOT blindly resent.
CREATE OR REPLACE FUNCTION public.recover_stuck_campaign_send_records(p_lease_age_minutes integer DEFAULT 5)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v_n integer;
BEGIN
  UPDATE campaign_send_records
  SET status = 'uncertain', updated_at = NOW()
  WHERE status = 'sending'
    AND claimed_at < NOW() - make_interval(mins => p_lease_age_minutes);
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.recover_stuck_campaign_send_records(integer) FROM PUBLIC, anon, authenticated;
GRANT  EXECUTE ON FUNCTION public.recover_stuck_campaign_send_records(integer) TO service_role;
