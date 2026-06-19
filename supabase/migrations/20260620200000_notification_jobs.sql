-- =============================================================================
-- TW-009 trusted lifecycle notifications + TW-010 durable per-recipient dedup
-- Version : 20260620200000
-- Depends : delivery_events, deliveries, append_delivery_event
--
-- notification_jobs doubles as the durable send record:
--   * created ONLY from trusted lifecycle events (trigger on delivery_events)
--   * server derives recipient + template + language (client cannot choose)
--   * UNIQUE dedup_key (event+recipient+channel+template) prevents duplicates,
--     including crash-after-send: the row is the single source of truth.
-- Send-record statuses: pending → sending → sent | failed | uncertain | requires_review
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.notification_jobs (
  id                 UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  lifecycle_event_id UUID        NULL,                 -- delivery_events.id when available
  delivery_id        UUID        NULL REFERENCES public.deliveries(id) ON DELETE CASCADE,
  event_type         TEXT        NOT NULL,
  recipient_user_id  UUID        NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  template_key       TEXT        NOT NULL,
  language           TEXT        NOT NULL DEFAULT 'ar',
  channel            TEXT        NOT NULL DEFAULT 'push',
  dedup_key          TEXT        NOT NULL,
  status             TEXT        NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending','sending','sent','failed','uncertain','requires_review')),
  provider_ref       TEXT        NULL,
  attempt_count      INT         NOT NULL DEFAULT 0,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_notification_jobs_dedup UNIQUE (dedup_key)
);

CREATE INDEX IF NOT EXISTS idx_notification_jobs_delivery ON public.notification_jobs (delivery_id);
CREATE INDEX IF NOT EXISTS idx_notification_jobs_pending
  ON public.notification_jobs (status) WHERE status IN ('pending','sending');

ALTER TABLE public.notification_jobs ENABLE ROW LEVEL SECURITY;
CREATE POLICY "recipient_reads_own_jobs" ON public.notification_jobs
  FOR SELECT USING (recipient_user_id = auth.uid());
-- writes happen via SECURITY DEFINER functions / service_role only.

-- =============================================================================
-- enqueue_notification_job — server-owned event→template/recipient map.
-- Mirrors supabase/functions/_shared/notification-map.ts.
-- =============================================================================
CREATE OR REPLACE FUNCTION public.enqueue_notification_job(
  p_delivery_id        UUID,
  p_event_type         TEXT,
  p_lifecycle_event_id UUID DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_recipient_role TEXT;
  v_template       TEXT;
  v_recipient_id   UUID;
  v_delivery       RECORD;
  v_dedup          TEXT;
BEGIN
  -- Server-owned mapping (event_type → recipient role + template key)
  CASE p_event_type
    WHEN 'driver_accepted'      THEN v_recipient_role := 'store';  v_template := 'driver_found';
    WHEN 'arriving_pickup'      THEN v_recipient_role := 'store';  v_template := 'driver_arrived';
    WHEN 'picked_up'            THEN v_recipient_role := 'store';  v_template := 'order_picked_up';
    WHEN 'arrived_destination'  THEN v_recipient_role := 'store';  v_template := 'driver_at_destination';
    WHEN 'delivered'            THEN v_recipient_role := 'store';  v_template := 'order_delivered';
    WHEN 'cancelled'            THEN v_recipient_role := 'driver'; v_template := 'order_cancelled';
    WHEN 'earnings_under_review'THEN v_recipient_role := 'driver'; v_template := 'earnings_review';
    WHEN 'earnings_resolved'    THEN v_recipient_role := 'driver'; v_template := 'earnings_resolved';
    ELSE RETURN;  -- unmapped event → no notification
  END CASE;

  IF p_delivery_id IS NULL THEN RETURN; END IF;

  SELECT store_user_id, driver_user_id INTO v_delivery
  FROM deliveries WHERE id = p_delivery_id;
  IF NOT FOUND THEN RETURN; END IF;

  v_recipient_id := CASE WHEN v_recipient_role = 'store'
                         THEN v_delivery.store_user_id
                         ELSE v_delivery.driver_user_id END;
  IF v_recipient_id IS NULL THEN RETURN; END IF;

  v_dedup := concat_ws(':', p_delivery_id::TEXT, p_event_type, v_recipient_id::TEXT, v_template, 'push');

  -- Durable, deduplicated: one row per event/recipient/channel/template.
  INSERT INTO notification_jobs
    (lifecycle_event_id, delivery_id, event_type, recipient_user_id, template_key, language, channel, dedup_key)
  VALUES
    (p_lifecycle_event_id, p_delivery_id, p_event_type, v_recipient_id, v_template, 'ar', 'push', v_dedup)
  ON CONFLICT (dedup_key) DO NOTHING;
END;
$$;

-- Trigger: every trusted delivery_event enqueues its mapped notification job.
-- delivery_events are appended only by SECURITY DEFINER lifecycle RPCs, so clients
-- cannot fabricate notification jobs for fake transitions.
CREATE OR REPLACE FUNCTION public._trg_enqueue_notification()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.delivery_id IS NOT NULL THEN
    PERFORM enqueue_notification_job(NEW.delivery_id, NEW.event_type, NEW.id);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enqueue_notification ON public.delivery_events;
CREATE TRIGGER trg_enqueue_notification
  AFTER INSERT ON public.delivery_events
  FOR EACH ROW EXECUTE FUNCTION _trg_enqueue_notification();

-- =============================================================================
-- Durable send-record state machine (TW-010)
-- claim_notification_job: pending → sending (atomic; only one worker wins).
-- mark_notification_job:  sending → sent | failed | uncertain | requires_review.
-- A send that succeeded but whose worker crashed leaves the row in 'sending';
-- recover_stuck_notification_jobs re-classifies long-'sending' rows to 'uncertain'
-- for reconciliation rather than blind resend.
-- =============================================================================
CREATE OR REPLACE FUNCTION public.claim_notification_job(p_job_id UUID)
RETURNS JSON
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_job notification_jobs%ROWTYPE;
BEGIN
  UPDATE notification_jobs
  SET status = 'sending', attempt_count = attempt_count + 1, updated_at = NOW()
  WHERE id = p_job_id AND status IN ('pending','failed')
  RETURNING * INTO v_job;
  IF NOT FOUND THEN
    SELECT * INTO v_job FROM notification_jobs WHERE id = p_job_id;
    RETURN json_build_object('claimed', false, 'status', v_job.status);
  END IF;
  RETURN json_build_object('claimed', true, 'job_id', v_job.id,
    'recipient_user_id', v_job.recipient_user_id, 'template_key', v_job.template_key,
    'language', v_job.language, 'event_type', v_job.event_type, 'delivery_id', v_job.delivery_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.mark_notification_job(
  p_job_id UUID, p_status TEXT, p_provider_ref TEXT DEFAULT NULL
)
RETURNS VOID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF p_status NOT IN ('sent','failed','uncertain','requires_review') THEN
    RAISE EXCEPTION 'invalid notification status %', p_status;
  END IF;
  UPDATE notification_jobs
  SET status = p_status, provider_ref = COALESCE(p_provider_ref, provider_ref), updated_at = NOW()
  WHERE id = p_job_id AND status = 'sending';
END;
$$;

CREATE OR REPLACE FUNCTION public.recover_stuck_notification_jobs(p_max_age_s INT DEFAULT 120)
RETURNS INT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_count INT;
BEGIN
  -- Worker likely crashed AFTER provider call: do NOT auto-resend; flag uncertain.
  UPDATE notification_jobs
  SET status = 'uncertain', updated_at = NOW()
  WHERE status = 'sending' AND updated_at < NOW() - make_interval(secs => p_max_age_s);
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

GRANT EXECUTE ON FUNCTION public.claim_notification_job(UUID)        TO service_role;
GRANT EXECUTE ON FUNCTION public.mark_notification_job(UUID, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.recover_stuck_notification_jobs(INT) TO service_role;

COMMENT ON TABLE public.notification_jobs IS
  'Trusted lifecycle notification jobs + durable per-recipient send records. '
  'Created only from delivery_events; UNIQUE dedup_key prevents duplicate sends.';
