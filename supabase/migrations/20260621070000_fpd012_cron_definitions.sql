-- =============================================================================
-- Migration: FPD-012 — production-reproducible cron definitions
-- Version  : 20260621070000
-- Forward-only corrective migration.
--
-- Fixes:
--   1. process-scheduled-notifications was registered with a PLACEHOLDER body
--      ('SELECT 1'). Replace it with the real worker invocation (net.http_post
--      to the Edge Function), every minute.
--   2. Store-response expiry ran every 2 minutes — FPD-012 requires at least
--      every minute. Reschedule to '* * * * *'.
--   3. Lifecycle drain already runs every minute (kept).
--   4. Add dispatch-broadcasts runner (every minute) so durable broadcast/
--      campaign records are actually drained.
--
-- Secrets: NO secret is embedded in SQL. Each Edge-Function job reads its bearer
-- token from Supabase Vault (vault.decrypted_secrets). Operators must set:
--   * PROJECT_SERVICE_ROLE_KEY — service-role JWT, used by the cron jobs that
--     call process-scheduled-notifications and dispatch-broadcasts (both authorize
--     a service-role bearer).
--   * CRON_DRAIN_SECRET — shared secret for drain-notification-jobs (unchanged).
-- If a secret is absent, the job calls with an empty bearer and the Edge Function
-- returns 401 (no data change) — safe until the secret is configured.
--
-- Reproducible locally: `npx supabase db reset` registers all jobs; the test
-- supabase/tests/fpd012_cron_definitions.sql asserts names, schedules and commands.
-- =============================================================================

DO $$
DECLARE
  v_url_base text := 'https://eurjdhzdqlurvbgyeqgg.supabase.co/functions/v1/';
BEGIN
  -- 1. Real process-scheduled-notifications worker (replace placeholder).
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'process-scheduled-notifications') THEN
    PERFORM cron.unschedule('process-scheduled-notifications');
  END IF;
  PERFORM cron.schedule(
    'process-scheduled-notifications',
    '* * * * *',
    format($cmd$
      SELECT net.http_post(
        url     := %L,
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || COALESCE(
            (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'PROJECT_SERVICE_ROLE_KEY' LIMIT 1), '')
        ),
        body    := '{}'::jsonb
      );
    $cmd$, v_url_base || 'process-scheduled-notifications')
  );

  -- 2. Store-response expiry — at least every minute.
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'expire-store-arrival-responses') THEN
    PERFORM cron.unschedule('expire-store-arrival-responses');
  END IF;
  PERFORM cron.schedule(
    'expire-store-arrival-responses',
    '* * * * *',
    $cmd$SELECT public.expire_store_arrival_responses(120)$cmd$
  );

  -- 3. Lifecycle drain — every minute (recreate to guarantee presence + schedule).
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'drain-notification-jobs') THEN
    PERFORM cron.unschedule('drain-notification-jobs');
  END IF;
  PERFORM cron.schedule(
    'drain-notification-jobs',
    '* * * * *',
    format($cmd$
      SELECT net.http_post(
        url     := %L,
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || COALESCE(
            (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'CRON_DRAIN_SECRET' LIMIT 1), '')
        ),
        body    := '{}'::jsonb
      );
    $cmd$, v_url_base || 'drain-notification-jobs')
  );

  -- 4. Broadcast dispatcher — every minute (durable per-recipient fan-out).
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'dispatch-broadcasts') THEN
    PERFORM cron.unschedule('dispatch-broadcasts');
  END IF;
  PERFORM cron.schedule(
    'dispatch-broadcasts',
    '* * * * *',
    format($cmd$
      SELECT net.http_post(
        url     := %L,
        headers := jsonb_build_object(
          'Content-Type', 'application/json',
          'Authorization', 'Bearer ' || COALESCE(
            (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'PROJECT_SERVICE_ROLE_KEY' LIMIT 1), '')
        ),
        body    := '{}'::jsonb
      );
    $cmd$, v_url_base || 'dispatch-broadcasts')
  );
END $$;
