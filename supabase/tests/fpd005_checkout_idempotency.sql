-- =============================================================================
-- FPD-005 — checkout / Paymob intention idempotency state machine
-- =============================================================================
BEGIN;
SET LOCAL session_replication_role = 'replica'; -- fixtures: bypass FK + triggers

DO $$
DECLARE
  v_store   uuid := gen_random_uuid();
  v_key     text := 'fpd5-key-1';
  v_a1 json; v_a2 json; v_attempt uuid;
  v_c1 json; v_c2 json; v_c3 json;
BEGIN
  -- T1: one idempotency key -> one attempt row
  v_a1 := begin_checkout(v_key, v_store, NULL);
  v_a2 := begin_checkout(v_key, v_store, NULL);
  ASSERT (v_a1->>'attempt_id') = (v_a2->>'attempt_id'), 'T1: one attempt per key';
  v_attempt := (v_a1->>'attempt_id')::uuid;
  ASSERT (SELECT count(*) FROM checkout_attempts WHERE idempotency_key = v_key) = 1,
    'T1: exactly one attempt row';

  -- T2: first caller atomically claims intent creation
  v_c1 := claim_checkout_card_intent(v_attempt);
  ASSERT v_c1->>'action' = 'create', 'T2: first claim wins';
  ASSERT (SELECT status FROM checkout_attempts WHERE id = v_attempt) = 'creating_intent',
    'T2: status moved to creating_intent';

  -- T3: a concurrent caller is blocked (no second Paymob intention)
  v_c2 := claim_checkout_card_intent(v_attempt);
  ASSERT v_c2->>'action' = 'in_progress', 'T3: concurrent claim blocked';

  -- T4: record the intention -> card_pending; retries return the SAME intention
  PERFORM record_checkout_card_intent(
    v_attempt, gen_random_uuid(), 'no_credit', 100, 0, 100,
    gen_random_uuid(), 'secret_abc', 'https://checkout/x', 'pubkey_1');
  ASSERT (SELECT status FROM checkout_attempts WHERE id = v_attempt) = 'card_pending',
    'T4: status card_pending after record';

  v_c3 := claim_checkout_card_intent(v_attempt);
  ASSERT v_c3->>'action' = 'return_existing', 'T4: card_pending returns existing';
  ASSERT v_c3->>'client_secret' = 'secret_abc', 'T4: same client_secret returned';
  ASSERT v_c3->>'checkout_url' = 'https://checkout/x', 'T4: same checkout_url returned';
  ASSERT v_c3->>'public_key' = 'pubkey_1', 'T4: same public_key returned';
END $$;

-- T5: release on failure returns the claim to 'started' so the key can retry
DO $$
DECLARE
  v_store uuid := gen_random_uuid();
  v_key   text := 'fpd5-key-2';
  v_a json; v_attempt uuid; v_c1 json; v_c2 json;
BEGIN
  v_a := begin_checkout(v_key, v_store, NULL);
  v_attempt := (v_a->>'attempt_id')::uuid;

  v_c1 := claim_checkout_card_intent(v_attempt);
  ASSERT v_c1->>'action' = 'create', 'T5: claim';

  PERFORM release_checkout_card_intent(v_attempt, 'started');
  ASSERT (SELECT status FROM checkout_attempts WHERE id = v_attempt) = 'started',
    'T5: released back to started';

  v_c2 := claim_checkout_card_intent(v_attempt);
  ASSERT v_c2->>'action' = 'create', 'T5: re-claim allowed after release';
END $$;

-- T6: terminal states are returned as-is (never re-create an intention)
DO $$
DECLARE
  v_store uuid := gen_random_uuid();
  v_key   text := 'fpd5-key-3';
  v_a json; v_attempt uuid; v_c json;
BEGIN
  v_a := begin_checkout(v_key, v_store, NULL);
  v_attempt := (v_a->>'attempt_id')::uuid;
  UPDATE checkout_attempts SET status = 'paid_by_credit' WHERE id = v_attempt;
  v_c := claim_checkout_card_intent(v_attempt);
  ASSERT v_c->>'action' = 'terminal', 'T6: terminal action';
  ASSERT v_c->>'status' = 'paid_by_credit', 'T6: terminal status preserved';
END $$;

ROLLBACK;
