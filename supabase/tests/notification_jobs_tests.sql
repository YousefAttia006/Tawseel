-- =============================================================================
-- TW-009/010 notification jobs + durable dedup — SQL tests (run later, disposable DB)
-- Requires migrations through 20260620200000. All changes rolled back.
-- =============================================================================
BEGIN;

DO $$
BEGIN
  ASSERT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name='notification_jobs'),
    'notification_jobs missing';
  ASSERT EXISTS (SELECT 1 FROM pg_indexes
    WHERE tablename='notification_jobs' AND indexname='uq_notification_jobs_dedup'),
    'dedup unique index missing';
  ASSERT EXISTS (SELECT 1 FROM pg_proc WHERE proname='enqueue_notification_job'), 'enqueue missing';
  ASSERT EXISTS (SELECT 1 FROM pg_proc WHERE proname='claim_notification_job'), 'claim missing';
  ASSERT EXISTS (SELECT 1 FROM pg_proc WHERE proname='mark_notification_job'), 'mark missing';
  ASSERT EXISTS (SELECT 1 FROM pg_proc WHERE proname='recover_stuck_notification_jobs'),
    'recovery missing';
  ASSERT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='trg_enqueue_notification'),
    'enqueue trigger missing';
END $$;

-- Unknown/fake events map to no job (server-owned map rejects them).
DO $$
DECLARE src TEXT;
BEGIN
  SELECT prosrc INTO src FROM pg_proc WHERE proname='enqueue_notification_job';
  ASSERT src LIKE '%ELSE RETURN%', 'unmapped events must produce no job';
  ASSERT src LIKE '%ON CONFLICT (dedup_key) DO NOTHING%', 'dedup on conflict missing';
  -- recipient derived from the delivery row, not from any client input
  ASSERT src LIKE '%store_user_id%' AND src LIKE '%driver_user_id%',
    'recipient must be derived server-side from the delivery';
END $$;

-- Durable state machine: claim only from pending/failed; mark only from sending.
DO $$
DECLARE src TEXT;
BEGIN
  SELECT prosrc INTO src FROM pg_proc WHERE proname='claim_notification_job' LIMIT 1;
  ASSERT src LIKE '%status IN%' AND src LIKE '%pending%' AND src LIKE '%failed%', 'claim must guard source state';
  SELECT prosrc INTO src FROM pg_proc WHERE proname='mark_notification_job';
  ASSERT src LIKE '%status = ''sending''%', 'mark must require sending state';
  SELECT prosrc INTO src FROM pg_proc WHERE proname='recover_stuck_notification_jobs';
  ASSERT src LIKE '%uncertain%', 'stuck recovery must mark uncertain (no blind resend)';
END $$;

SELECT 'notification_jobs_tests: structural assertions passed' AS result;
ROLLBACK;
