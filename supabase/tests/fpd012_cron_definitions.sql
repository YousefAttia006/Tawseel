-- =============================================================================
-- FPD-012 — production-reproducible cron definitions
-- Verifies job names, schedules (>= every minute) and real (non-placeholder)
-- commands with no embedded secrets.
-- =============================================================================
DO $$
DECLARE r RECORD;
BEGIN
  -- All four workers present and running every minute.
  FOR r IN SELECT unnest(ARRAY[
    'process-scheduled-notifications',
    'expire-store-arrival-responses',
    'drain-notification-jobs',
    'dispatch-broadcasts'
  ]) AS jobname
  LOOP
    ASSERT EXISTS (SELECT 1 FROM cron.job WHERE jobname = r.jobname),
      'cron job missing: ' || r.jobname;
    ASSERT (SELECT schedule FROM cron.job WHERE jobname = r.jobname) = '* * * * *',
      'cron job not every-minute: ' || r.jobname;
  END LOOP;

  -- process-scheduled-notifications runs the REAL worker (no placeholder).
  ASSERT (SELECT command FROM cron.job WHERE jobname = 'process-scheduled-notifications')
           LIKE '%process-scheduled-notifications%',
    'process-scheduled-notifications command must call the Edge Function';
  ASSERT (SELECT command FROM cron.job WHERE jobname = 'process-scheduled-notifications')
           NOT LIKE '%SELECT 1%',
    'process-scheduled-notifications must not use the placeholder body';

  -- Store-response expiry calls the real SQL worker.
  ASSERT (SELECT command FROM cron.job WHERE jobname = 'expire-store-arrival-responses')
           LIKE '%expire_store_arrival_responses%',
    'expire-store-arrival-responses must call expire_store_arrival_responses';

  -- Drain calls its Edge Function and reads its secret from vault (not inline).
  ASSERT (SELECT command FROM cron.job WHERE jobname = 'drain-notification-jobs')
           LIKE '%drain-notification-jobs%',
    'drain command must call the drain Edge Function';
  ASSERT (SELECT command FROM cron.job WHERE jobname = 'drain-notification-jobs')
           LIKE '%vault.decrypted_secrets%',
    'drain command must read its secret from vault (no inline secret)';

  -- No job embeds a literal bearer secret (all use vault lookups).
  ASSERT NOT EXISTS (
    SELECT 1 FROM cron.job
    WHERE jobname IN ('process-scheduled-notifications','drain-notification-jobs','dispatch-broadcasts')
      AND command !~ 'vault\.decrypted_secrets'
  ), 'every Edge-Function cron job must read its bearer from vault';
END $$;
