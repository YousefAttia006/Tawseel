-- =============================================================================
-- Test suite 07: RLS enablement and function privilege checks
-- =============================================================================
BEGIN;

-- T01: RLS is enabled on all sensitive tables
DO $$ BEGIN
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE relname='deliveries'        AND relnamespace='public'::regnamespace), 'RLS not enabled on deliveries';
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE relname='driver_profiles'   AND relnamespace='public'::regnamespace), 'RLS not enabled on driver_profiles';
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE relname='store_profiles'    AND relnamespace='public'::regnamespace), 'RLS not enabled on store_profiles';
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE relname='user_roles'        AND relnamespace='public'::regnamespace), 'RLS not enabled on user_roles';
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE relname='notifications'     AND relnamespace='public'::regnamespace), 'RLS not enabled on notifications';
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE relname='delivery_events'   AND relnamespace='public'::regnamespace), 'RLS not enabled on delivery_events';
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE relname='store_credit_ledger' AND relnamespace='public'::regnamespace), 'RLS not enabled on store_credit_ledger';
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE relname='rider_earnings_review' AND relnamespace='public'::regnamespace), 'RLS not enabled on rider_earnings_review';
END $$;

-- T02: apply_store_credit_refund is SECURITY DEFINER
DO $$ BEGIN
  ASSERT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'apply_store_credit_refund' AND p.prosecdef = true
  ), 'apply_store_credit_refund must be SECURITY DEFINER';
END $$;

-- T03: anon role cannot execute sensitive financial functions
-- (Privilege revocation is enforced by migration 20260620330000)
DO $$ BEGIN
  ASSERT NOT EXISTS (
    SELECT 1 FROM information_schema.role_routine_grants
    WHERE routine_schema = 'public'
      AND routine_name = 'apply_store_credit_refund'
      AND grantee IN ('anon', 'authenticated', 'PUBLIC')
  ), 'apply_store_credit_refund must not be granted to anon/authenticated';
END $$;

-- T04: append_delivery_event is SECURITY DEFINER
DO $$ BEGIN
  ASSERT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public' AND p.proname = 'append_delivery_event' AND p.prosecdef = true
  ), 'append_delivery_event must be SECURITY DEFINER';
END $$;

-- T05: cron jobs are registered (store-response timeout + drain worker)
DO $$ BEGIN
  ASSERT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'expire-store-arrival-responses'),
    'expire-store-arrival-responses cron job must be registered';
  ASSERT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'drain-notification-jobs'),
    'drain-notification-jobs cron job must be registered';
  ASSERT EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'process-scheduled-notifications'),
    'process-scheduled-notifications cron job must still exist';
END $$;

-- T06: checkout_attempts table exists and has the required columns
DO $$ BEGIN
  ASSERT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='checkout_attempts'),
    'checkout_attempts table must exist';
  ASSERT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='checkout_attempts' AND column_name='idempotency_key'),
    'checkout_attempts.idempotency_key must exist';
  ASSERT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='public' AND table_name='checkout_attempts' AND column_name='delivery_id'),
    'checkout_attempts.delivery_id must exist';
END $$;

ROLLBACK;
