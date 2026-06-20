-- Migration: enable_pg_cron_and_schedule_notifications
-- Remote version: 20260606135001
-- Originally applied via Supabase MCP. Converted from stub to executable locally.

-- Register the scheduled-notifications pg_cron job (mirrors the remote setup).
-- The job calls a Supabase Edge Function; on local it will fail gracefully (no Edge Function).
SELECT cron.schedule(
  'process-scheduled-notifications',
  '* * * * *',
  $$ SELECT 1 $$ -- placeholder body; remote runs net.http_post to Edge Function
) WHERE NOT EXISTS (
  SELECT 1 FROM cron.job WHERE jobname = 'process-scheduled-notifications'
);
