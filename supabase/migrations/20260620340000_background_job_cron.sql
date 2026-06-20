-- =============================================================================
-- Migration: Blocker 3 — Background job scheduling (pg_cron wiring)
-- Version  : 20260620340000
--
-- Existing pg_cron job (confirmed present on remote):
--   jobid 1 — "process-scheduled-notifications"
--   schedule: every minute (*/1 * * * *)
--   command: net.http_post to process-scheduled-notifications Edge Function
--   status: active ✓
--
-- Missing jobs (added here):
--   A. expire_store_arrival_responses — every 2 minutes, pure SQL
--   B. drain-notification-jobs        — every minute, Edge Function via pg_net
--
-- DEPLOYMENT CHECKLIST (manual actions required before applying remotely):
--
--   Step 1 — Deploy Edge Functions (NOT done in this migration):
--     npx supabase functions deploy drain-notification-jobs
--
--   Step 2 — Set CRON_SECRET in Supabase Vault or environment:
--     The drain-notification-jobs Edge Function MUST verify a shared secret
--     in the Authorization header to reject unauthenticated callers.
--     Set the secret in Supabase Dashboard → Edge Functions → Secrets.
--     The pg_cron job reads this secret from vault.decrypted_secrets.
--
--   Step 3 — Apply this migration:
--     npx supabase migration repair --status applied 20260620340000
--     (on existing remote where pg_cron already has job 1)
--     OR: npx supabase db reset (on fresh local environment)
--
--   Step 4 — Verify:
--     SELECT * FROM cron.job ORDER BY jobid;
--     SELECT * FROM cron.job_run_details ORDER BY start_time DESC LIMIT 20;
-- =============================================================================

-- ── A. Store-response timeout: expire_store_arrival_responses ─────────────────
-- Runs every 2 minutes as pure SQL (no Edge Function needed — the function
-- already runs as a SECURITY DEFINER that postgres can call directly).
-- Writes 'no_response' for deliveries where arrived_pickup_at is older than
-- the 120-second window and no store_response has been recorded.

SELECT cron.schedule(
  'expire-store-arrival-responses',      -- job name
  '*/2 * * * *',                          -- every 2 minutes
  $$SELECT public.expire_store_arrival_responses(120)$$
)
WHERE NOT EXISTS (
  SELECT 1 FROM cron.job WHERE jobname = 'expire-store-arrival-responses'
);

-- ── B. Lifecycle notification job drain via Edge Function ─────────────────────
-- Calls drain-notification-jobs Edge Function every minute.
-- The function claims pending notification_jobs rows (FOR UPDATE SKIP LOCKED),
-- then calls send-delivery-notification for each claimed job.
--
-- SECURITY NOTE: The Edge Function endpoint is protected by a shared secret
-- read from Supabase Vault. The pg_cron command passes it in the Authorization
-- header. The secret must be set before this job runs.
--
-- If the vault secret is not yet set, this job will call the endpoint with
-- an empty Authorization — the function must return 401 and NOT process jobs.
-- No data corruption occurs on unauthorized calls.

SELECT cron.schedule(
  'drain-notification-jobs',
  '* * * * *',                            -- every minute
  $$
  SELECT net.http_post(
    url     := 'https://eurjdhzdqlurvbgyeqgg.supabase.co/functions/v1/drain-notification-jobs',
    headers := jsonb_build_object(
      'Content-Type',  'application/json',
      'Authorization', 'Bearer ' || COALESCE(
        (SELECT decrypted_secret FROM vault.decrypted_secrets WHERE name = 'CRON_DRAIN_SECRET' LIMIT 1),
        ''
      )
    ),
    body    := '{}'::jsonb
  ) AS request_id
  $$
)
WHERE NOT EXISTS (
  SELECT 1 FROM cron.job WHERE jobname = 'drain-notification-jobs'
);

-- ── Reference: existing process-scheduled-notifications job ──────────────────
-- This job was already created on the remote project (jobid = 1).
-- It calls process-scheduled-notifications Edge Function every minute.
-- DO NOT recreate it here — the WHERE NOT EXISTS guard above prevents duplicates
-- but this job is outside the scope of this migration.
--
-- Confirmed cron schedule (2026-06-20):
--   jobname  : process-scheduled-notifications
--   schedule : * * * * *
--   command  : net.http_post → process-scheduled-notifications
--   active   : true

-- ── Drain Edge Function contract (implemented in supabase/functions/drain-notification-jobs/) ──
-- The drain-notification-jobs function must:
--   1. Verify Authorization header matches CRON_DRAIN_SECRET → 401 if not
--   2. Call claim_notification_job() to atomically claim one pending job (SKIP LOCKED)
--   3. For each claimed job: POST to send-delivery-notification with { delivery_id, job_id }
--   4. On provider success: call mark_notification_job(job_id, 'sent', provider_ref)
--   5. On provider failure: call mark_notification_job(job_id, 'failed', null)
--   6. On uncertain outcome: call mark_notification_job(job_id, 'uncertain', null)
--   7. On crash/timeout: job stays 'sending'; recover_stuck_notification_jobs handles it
--   8. Return { claimed, sent, failed, uncertain } counts

-- =============================================================================
-- SQL test stubs (Docker unavailable — non-executable comments)
-- =============================================================================
--
-- Test 1: expire_store_arrival_responses is idempotent
--   -- Create delivery with arrived_pickup_at 3 minutes ago, no store_response
--   SELECT expire_store_arrival_responses(120); -- returns 1
--   SELECT expire_store_arrival_responses(120); -- returns 0 (already set)
--   SELECT store_response FROM deliveries WHERE id = $D; -- 'no_response'
--
-- Test 2: cron job present
--   SELECT jobname FROM cron.job WHERE jobname = 'expire-store-arrival-responses';
--   -- row exists
--
-- Test 3: drain job present
--   SELECT jobname FROM cron.job WHERE jobname = 'drain-notification-jobs';
--   -- row exists
--
-- Test 4: drain job does not duplicate original process-scheduled-notifications
--   SELECT COUNT(*) FROM cron.job WHERE jobname = 'process-scheduled-notifications';
--   -- exactly 1
-- =============================================================================
