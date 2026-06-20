-- =============================================================================
-- FPD-010 — broadcast + scheduled-campaign per-recipient durability
-- Verifies: atomic per-record claim, 'uncertain' is never auto-resent, and
-- crash recovery reconciles stuck 'sending' records to 'uncertain'.
-- =============================================================================
BEGIN;
SET LOCAL session_replication_role = 'replica'; -- fixtures: bypass FK + triggers

-- ── broadcast_send_records: atomic claim of only 'pending' ───────────────────
DO $$
DECLARE
  v_b uuid := gen_random_uuid();
  r1 uuid := gen_random_uuid(); r2 uuid := gen_random_uuid(); r3 uuid := gen_random_uuid();
  v_claimed int;
BEGIN
  INSERT INTO broadcast_send_records (broadcast_id, recipient_user_id, channel, status) VALUES
    (v_b, r1, 'push', 'pending'),
    (v_b, r2, 'push', 'uncertain'),
    (v_b, r3, 'push', 'sent');

  WITH upd AS (
    UPDATE broadcast_send_records SET status = 'sending', claimed_at = now()
    WHERE broadcast_id = v_b AND channel = 'push' AND status = 'pending'
    RETURNING 1
  ) SELECT count(*) INTO v_claimed FROM upd;
  ASSERT v_claimed = 1, 'B1: only the pending record is claimed';
  ASSERT (SELECT status FROM broadcast_send_records WHERE recipient_user_id = r2) = 'uncertain',
    'B2: uncertain record is NOT re-sent';
  ASSERT (SELECT status FROM broadcast_send_records WHERE recipient_user_id = r3) = 'sent',
    'B2: sent record untouched';

  WITH upd2 AS (
    UPDATE broadcast_send_records SET status = 'sending'
    WHERE broadcast_id = v_b AND channel = 'push' AND status = 'pending'
    RETURNING 1
  ) SELECT count(*) INTO v_claimed FROM upd2;
  ASSERT v_claimed = 0, 'B3: a concurrent claim finds nothing left to claim';
END $$;

-- ── campaign_send_records: atomic claim + crash recovery ─────────────────────
DO $$
DECLARE
  v_c uuid := gen_random_uuid();
  r1 uuid := gen_random_uuid(); r2 uuid := gen_random_uuid();
  v_claimed int; v_recovered int;
BEGIN
  INSERT INTO campaign_send_records (campaign_id, recipient_user_id, channel, status, claimed_at) VALUES
    (v_c, r1, 'push', 'pending', NULL),
    (v_c, r2, 'push', 'sending', now() - interval '10 minutes');  -- stuck (crashed worker)

  WITH upd AS (
    UPDATE campaign_send_records SET status = 'sending', claimed_at = now()
    WHERE campaign_id = v_c AND channel = 'push' AND status = 'pending'
    RETURNING 1
  ) SELECT count(*) INTO v_claimed FROM upd;
  ASSERT v_claimed = 1, 'C1: only the pending record is claimed';

  v_recovered := recover_stuck_campaign_send_records(5);
  ASSERT v_recovered = 1, 'C2: exactly one stuck record recovered';
  ASSERT (SELECT status FROM campaign_send_records WHERE recipient_user_id = r2) = 'uncertain',
    'C2: stuck sending -> uncertain (not blindly resent)';
  ASSERT (SELECT status FROM campaign_send_records WHERE recipient_user_id = r1) = 'sending',
    'C2: freshly claimed record untouched by recovery';
END $$;

ROLLBACK;
