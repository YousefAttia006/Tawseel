-- Add no-arg overload of claim_notification_job for drain workers.
-- The (p_job_id UUID) version claims a specific job; this version claims the
-- next pending job atomically (oldest-first). Used by drain workers that
-- don't know the job ID in advance.

CREATE OR REPLACE FUNCTION public.claim_notification_job()
RETURNS JSON
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_job notification_jobs%ROWTYPE;
BEGIN
  UPDATE notification_jobs
  SET status = 'sending', attempt_count = attempt_count + 1, updated_at = NOW()
  WHERE id = (
    SELECT id FROM notification_jobs
    WHERE status IN ('pending', 'failed')
    ORDER BY created_at
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )
  RETURNING * INTO v_job;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN json_build_object(
    'claimed', true,
    'job_id', v_job.id,
    'recipient_user_id', v_job.recipient_user_id,
    'template_key', v_job.template_key,
    'language', v_job.language,
    'event_type', v_job.event_type,
    'delivery_id', v_job.delivery_id
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.claim_notification_job() TO service_role;
