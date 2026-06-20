-- =============================================================================
-- FPD-003 pre-OTP customer privacy + FPD-004 store/driver update lockdown
-- Exercises RLS as the 'authenticated' role with a JWT sub claim.
-- IDs are captured into variables BEFORE switching role (the authenticated role
-- cannot read the superuser-owned temp/fixture rows).
-- =============================================================================
BEGIN;
SET LOCAL session_replication_role = 'replica'; -- fixtures: bypass FK + triggers

CREATE TEMP TABLE _ids (k text PRIMARY KEY, v uuid);
INSERT INTO _ids(k, v) VALUES
  ('rider',    gen_random_uuid()),
  ('store',    gen_random_uuid()),
  ('other',    gen_random_uuid()),
  ('del_pre',  gen_random_uuid()),
  ('del_post', gen_random_uuid()),
  ('del_offer',gen_random_uuid());

-- Seed auth.users so FK-referencing child writes (events, history, ledger) are valid.
INSERT INTO auth.users (id) SELECT v FROM _ids WHERE k IN ('rider','store','other');

INSERT INTO driver_profiles (user_id, approval_status, is_online, vehicle_type)
SELECT v, 'approved', true, 'motorcycle' FROM _ids WHERE k = 'rider';
INSERT INTO user_roles (user_id, role)
SELECT v, 'driver' FROM _ids WHERE k IN ('rider','other');

INSERT INTO deliveries (id, store_user_id, driver_user_id, pickup_address, dropoff_address,
                        dropoff_lat, dropoff_lng, customer_phone, notes, status, store_total_amount)
SELECT (SELECT v FROM _ids WHERE k='del_pre'), (SELECT v FROM _ids WHERE k='store'),
       (SELECT v FROM _ids WHERE k='rider'),
       'Pickup', '12 Secret St, Cairo', 30.05, 31.24, '+201001234567', 'gate code 4455',
       'driver_accepted', 100;

INSERT INTO deliveries (id, store_user_id, driver_user_id, pickup_address, dropoff_address,
                        dropoff_lat, dropoff_lng, customer_phone, notes, status, store_total_amount)
SELECT (SELECT v FROM _ids WHERE k='del_post'), (SELECT v FROM _ids WHERE k='store'),
       (SELECT v FROM _ids WHERE k='rider'),
       'Pickup', '99 Other St, Cairo', 30.06, 31.25, '+201009998888', 'ring twice',
       'picked_up', 100;

INSERT INTO deliveries (id, store_user_id, driver_user_id, pickup_address, dropoff_address,
                        dropoff_lat, dropoff_lng, customer_phone, notes, status, store_total_amount, vehicle_type)
SELECT (SELECT v FROM _ids WHERE k='del_offer'), (SELECT v FROM _ids WHERE k='store'),
       NULL,
       'Pickup', '7 Hidden Ave, Cairo', 30.07, 31.26, '+201007776666', 'leave at door',
       'finding_driver', 100, 'motorcycle';

-- Production parity: Supabase grants base DML to authenticated; RLS then restricts.
-- Local baseline lacks these grants, so grant them inside this rolled-back txn.
GRANT SELECT, INSERT, UPDATE, DELETE ON public.deliveries TO authenticated;

SET LOCAL session_replication_role = 'origin'; -- RLS enforced from here

-- T01: rider cannot directly read a pre-pickup assigned delivery
DO $$
DECLARE v_rider uuid; v_del uuid; v_cnt int;
BEGIN
  SELECT v INTO v_rider FROM _ids WHERE k='rider';
  SELECT v INTO v_del   FROM _ids WHERE k='del_pre';
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', v_rider::text, 'role','authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  SELECT count(*) INTO v_cnt FROM deliveries WHERE id = v_del;
  RESET ROLE;
  ASSERT v_cnt = 0, 'T01: rider must NOT directly read a pre-pickup assigned delivery';
END $$;

-- T02: drivers cannot directly read finding_driver offers (PII leak closed)
DO $$
DECLARE v_other uuid; v_del uuid; v_cnt int;
BEGIN
  SELECT v INTO v_other FROM _ids WHERE k='other';
  SELECT v INTO v_del   FROM _ids WHERE k='del_offer';
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', v_other::text, 'role','authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  SELECT count(*) INTO v_cnt FROM deliveries WHERE id = v_del;
  RESET ROLE;
  ASSERT v_cnt = 0, 'T02: drivers must NOT directly read finding_driver offers';
END $$;

-- T03: assigned rider reads PII only post-pickup
DO $$
DECLARE v_rider uuid; v_del uuid; v_phone text;
BEGIN
  SELECT v INTO v_rider FROM _ids WHERE k='rider';
  SELECT v INTO v_del   FROM _ids WHERE k='del_post';
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', v_rider::text, 'role','authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  SELECT customer_phone INTO v_phone FROM deliveries WHERE id = v_del;
  RESET ROLE;
  ASSERT v_phone = '+201009998888', 'T03: assigned rider reads PII post-pickup';
END $$;

-- T04: non-assigned rider cannot read another rider''s post-pickup order
DO $$
DECLARE v_other uuid; v_del uuid; v_cnt int;
BEGIN
  SELECT v INTO v_other FROM _ids WHERE k='other';
  SELECT v INTO v_del   FROM _ids WHERE k='del_post';
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', v_other::text, 'role','authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  SELECT count(*) INTO v_cnt FROM deliveries WHERE id = v_del;
  RESET ROLE;
  ASSERT v_cnt = 0, 'T04: non-assigned rider cannot read the order';
END $$;

-- T05: store direct UPDATE is blocked (no update policy)
DO $$
DECLARE v_store uuid; v_del uuid; v_status text;
BEGIN
  SELECT v INTO v_store FROM _ids WHERE k='store';
  SELECT v INTO v_del   FROM _ids WHERE k='del_pre';
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', v_store::text, 'role','authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  UPDATE deliveries SET status = 'cancelled' WHERE id = v_del;
  RESET ROLE;
  SELECT status::text INTO v_status FROM deliveries WHERE id = v_del;
  ASSERT v_status = 'driver_accepted', 'T05: store direct UPDATE must not change status';
END $$;

-- T06: driver direct UPDATE is blocked
DO $$
DECLARE v_rider uuid; v_del uuid; v_status text;
BEGIN
  SELECT v INTO v_rider FROM _ids WHERE k='rider';
  SELECT v INTO v_del   FROM _ids WHERE k='del_post';
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', v_rider::text, 'role','authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  UPDATE deliveries SET status = 'delivered' WHERE id = v_del;
  RESET ROLE;
  SELECT status::text INTO v_status FROM deliveries WHERE id = v_del;
  ASSERT v_status = 'picked_up', 'T06: driver direct UPDATE must not change status';
END $$;

-- T07: cancellation works through the authorized RPC
DO $$
DECLARE v_store uuid; v_del uuid; v_res jsonb; v_status text;
BEGIN
  SELECT v INTO v_store FROM _ids WHERE k='store';
  SELECT v INTO v_del   FROM _ids WHERE k='del_pre';
  PERFORM set_config('request.jwt.claims',
    json_build_object('sub', v_store::text, 'role','authenticated')::text, true);
  SET LOCAL ROLE authenticated;
  v_res := cancel_delivery_by_participant(v_del, 'customer cancelled');
  RESET ROLE;
  ASSERT (v_res->>'ok')::boolean = true, 'T07: participant cancel RPC succeeds';
  SELECT status::text INTO v_status FROM deliveries WHERE id = v_del;
  ASSERT v_status = 'cancelled', 'T07: RPC cancellation sets status cancelled';
END $$;

ROLLBACK;
