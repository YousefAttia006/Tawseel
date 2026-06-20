-- =============================================================================
-- FPD-006 — credit refund result handling in process_paymob_payment
-- Only success === true marks 'compensated'; a failed refund => 'requires_review'.
-- =============================================================================
BEGIN;
SET LOCAL session_replication_role = 'replica'; -- fixtures: bypass FK + triggers

-- T1: refund succeeds -> attempt compensated, store credit increased
DO $$
DECLARE
  v_store  uuid := gen_random_uuid();
  v_del    uuid := gen_random_uuid();
  v_intent uuid := gen_random_uuid();
  v_att    uuid := gen_random_uuid();
  v_res    json;
BEGIN
  INSERT INTO store_profiles (user_id, store_id, store_credit, store_name)
  VALUES (v_store, 'STR-T1', 0, 'T1 Store');
  INSERT INTO deliveries (id, store_user_id, pickup_address, dropoff_address, status, store_total_amount)
  VALUES (v_del, v_store, 'P', 'D', 'pending', 100);
  INSERT INTO payment_intents (id, user_id, delivery_id, intent_type, amount_cents, status, currency)
  VALUES (v_intent, v_store, v_del, 'delivery_payment', 10000, 'pending', 'EGP');
  INSERT INTO checkout_attempts (id, idempotency_key, store_user_id, delivery_id, credit_applied,
                                 card_amount, payment_intent_id, status)
  VALUES (v_att, 'fpd6-ok', v_store, v_del, 50, 50, v_intent, 'card_pending');

  v_res := process_paymob_payment(v_intent, 'txn-ok', false, 10000, 'EGP');
  ASSERT v_res->>'reason' = 'marked_failed_compensated', 'T1: compensated reason';
  ASSERT (SELECT status FROM checkout_attempts WHERE id = v_att) = 'compensated', 'T1: attempt compensated';
  ASSERT (SELECT store_credit FROM store_profiles WHERE user_id = v_store) = 50, 'T1: credit returned';
END $$;

-- T2: refund fails (delivery/store not found) -> attempt requires_review, no credit change
DO $$
DECLARE
  v_store  uuid := gen_random_uuid();
  v_intent uuid := gen_random_uuid();
  v_att    uuid := gen_random_uuid();
  v_bad    uuid := gen_random_uuid();   -- non-existent delivery
  v_res    json;
BEGIN
  INSERT INTO store_profiles (user_id, store_id, store_credit, store_name)
  VALUES (v_store, 'STR-T2', 0, 'T2 Store');
  INSERT INTO payment_intents (id, user_id, delivery_id, intent_type, amount_cents, status, currency)
  VALUES (v_intent, v_store, NULL, 'delivery_payment', 10000, 'pending', 'EGP');
  INSERT INTO checkout_attempts (id, idempotency_key, store_user_id, delivery_id, credit_applied,
                                 card_amount, payment_intent_id, status)
  VALUES (v_att, 'fpd6-fail', v_store, v_bad, 50, 50, v_intent, 'card_pending');

  v_res := process_paymob_payment(v_intent, 'txn-fail', false, 10000, 'EGP');
  ASSERT v_res->>'reason' = 'compensation_requires_review', 'T2: requires_review reason';
  ASSERT (SELECT status FROM checkout_attempts WHERE id = v_att) = 'requires_review',
    'T2: attempt requires_review (refund did not apply)';
  ASSERT (SELECT store_credit FROM store_profiles WHERE user_id = v_store) = 0, 'T2: no credit change';
END $$;

ROLLBACK;
