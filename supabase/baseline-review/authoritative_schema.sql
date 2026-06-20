-- =============================================================================
-- AUTHORITATIVE SCHEMA BASELINE — REVIEW COPY
-- Source  : Remote Supabase project eurjdhzdqlurvbgyeqgg (schema-only read)
-- Exported: 2026-06-20 via Supabase MCP execute_sql (read-only)
-- Purpose : Human-review baseline before promoting to migration
--
-- SAFETY CHECKS (confirmed):
--   ✓ No INSERT / COPY / table data
--   ✓ No credentials, tokens, or passwords
--   ✓ No owner-specific GRANT/REVOKE for individual users
--   ✓ No environment-specific connection strings
--   ✓ Schema only — safe to review and promote
--
-- CONTENTS (in dependency order):
--   1. Extensions
--   2. Custom types (enums)
--   3. Foundational tables (auth-referenced)
--   4. Delivery and logistics tables
--   5. Payment tables
--   6. Financial ledger tables
--   7. Notification and broadcast tables
--   8. Core functions (has_role, haversine_km, apply_store_credit_refund, etc.)
--   9. RLS policies (foundational tables)
--   10. Indexes
--
-- HOW TO PROMOTE:
--   1. Review this file for any remaining issues.
--   2. Copy or symlink to:
--      supabase/migrations/20260419000000_baseline_schema.sql
--   3. On a FRESH environment: npx supabase db reset will run it.
--   4. On the EXISTING remote project:
--      npx supabase migration repair --status applied 20260419000000
--      (marks it applied without re-running, since tables already exist)
-- =============================================================================

-- ── 1. Extensions ─────────────────────────────────────────────────────────────
CREATE EXTENSION IF NOT EXISTS "uuid-ossp"      WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "pgcrypto"        WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "pg_net"          WITH SCHEMA extensions;
CREATE EXTENSION IF NOT EXISTS "pg_cron"         WITH SCHEMA extensions;

-- ── 2. Custom types ───────────────────────────────────────────────────────────
DO $$ BEGIN
  CREATE TYPE public.app_role AS ENUM ('store', 'driver', 'admin');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE public.approval_status AS ENUM ('pending', 'approved', 'rejected', 'suspended');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE public.delivery_status AS ENUM (
    'pending', 'finding_driver', 'driver_accepted',
    'arriving_pickup', 'picked_up', 'en_route', 'delivered', 'cancelled'
  );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE public.package_size AS ENUM ('small', 'medium', 'large');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  CREATE TYPE public.vehicle_type AS ENUM ('motorcycle', 'car');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ── 3. Foundational tables ────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.profiles (
  id         uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id    uuid        NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name  text        NOT NULL DEFAULT '',
  phone      text,
  email      text,
  avatar_url text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.user_roles (
  id      uuid           NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id uuid           NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  role    public.app_role NOT NULL,
  CONSTRAINT user_roles_user_id_role_key UNIQUE (user_id, role)
);

ALTER TABLE public.user_roles ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.store_profiles (
  id           uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id      uuid        NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  store_name   text        NOT NULL DEFAULT '',
  address      text,
  lat          double precision,
  lng          double precision,
  phone        text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  store_credit numeric     NOT NULL DEFAULT 0,
  store_id     text        UNIQUE,
  normalized_phone text
);

ALTER TABLE public.store_profiles ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.driver_profiles (
  id                          uuid                    NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id                     uuid                    NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  full_name                   text                    NOT NULL DEFAULT '',
  phone                       text,
  national_id_url             text,
  national_id_back_url        text,
  license_url                 text,
  selfie_url                  text,
  vehicle_type                public.vehicle_type     NOT NULL DEFAULT 'motorcycle',
  plate_number                text,
  approval_status             public.approval_status  NOT NULL DEFAULT 'pending',
  is_online                   boolean                 NOT NULL DEFAULT false,
  current_lat                 double precision,
  current_lng                 double precision,
  rating                      double precision                 DEFAULT 5.0,
  total_deliveries            integer                          DEFAULT 0,
  cancellation_count          integer                          DEFAULT 0,
  balance                     numeric                 NOT NULL DEFAULT 0,
  trial_deliveries_completed  integer                 NOT NULL DEFAULT 0,
  commission_per_delivery     numeric                 NOT NULL DEFAULT 5,
  second_phone                text,
  date_of_birth               date,
  national_id_number          text,
  governorate                 text,
  national_id_expiry          date,
  driving_license_expiry      date,
  driving_license_front_url   text,
  driving_license_back_url    text,
  vehicle_license_front_url   text,
  vehicle_license_back_url    text,
  vehicle_license_expiry      date,
  criminal_record_url         text,
  onboarding_completed        boolean                          DEFAULT false,
  admin_notes                 text,
  driver_status               text                    NOT NULL DEFAULT 'offline',
  acceptance_rate             numeric                          DEFAULT 100,
  last_active_at              timestamptz,
  created_at                  timestamptz             NOT NULL DEFAULT now(),
  updated_at                  timestamptz             NOT NULL DEFAULT now(),
  rider_id                    text                    UNIQUE,
  normalized_phone            text,
  phone_verification_status   text                    NOT NULL DEFAULT 'unverified',
  phone_verified_at           timestamptz,
  phone_verified_by           uuid,
  phone_verification_notes    text
);

ALTER TABLE public.driver_profiles ENABLE ROW LEVEL SECURITY;

-- ── 4. Delivery and logistics tables ─────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.deliveries (
  id                     uuid                    NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  store_user_id          uuid                    NOT NULL REFERENCES auth.users(id),
  driver_user_id         uuid                    REFERENCES auth.users(id),
  pickup_address         text                    NOT NULL,
  pickup_lat             double precision,
  pickup_lng             double precision,
  dropoff_address        text                    NOT NULL,
  dropoff_lat            double precision,
  dropoff_lng            double precision,
  notes                  text,
  customer_phone         text,
  vehicle_type           public.vehicle_type     NOT NULL DEFAULT 'motorcycle',
  package_size           public.package_size              DEFAULT 'small',
  status                 public.delivery_status  NOT NULL DEFAULT 'pending',
  dispatch_mode          text                    NOT NULL DEFAULT 'auto_assign',
  payout_amount          numeric                          DEFAULT 0,
  cash_amount            numeric                          DEFAULT 0,
  commission_amount      numeric                          DEFAULT 0,
  store_confirmed_handover boolean               NOT NULL DEFAULT false,
  store_confirmed_at     timestamptz,
  pickup_photo_url       text,
  delivery_photo_url     text,
  created_at             timestamptz             NOT NULL DEFAULT now(),
  accepted_at            timestamptz,
  picked_up_at           timestamptz,
  delivered_at           timestamptz,
  cancelled_at           timestamptz,
  updated_at             timestamptz             NOT NULL DEFAULT now(),
  payment_status         text                    NOT NULL DEFAULT 'unpaid',
  expected_pickup_at     timestamptz,
  pickup_grace_deadline  timestamptz,
  arrived_pickup_at      timestamptz,
  pickup_eta_seconds     integer,
  store_response         text                    CHECK (store_response IN ('arrived','not_arrived','order_not_ready')),
  store_response_at      timestamptz,
  store_delay_started_at timestamptz,
  expected_dropoff_at    timestamptz,
  dropoff_grace_deadline timestamptz,
  arrived_dropoff_at     timestamptz,
  dropoff_eta_seconds    integer
);

ALTER TABLE public.deliveries ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.delivery_events (
  id          uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  delivery_id uuid        NOT NULL REFERENCES public.deliveries(id) ON DELETE CASCADE,
  event_type  text        NOT NULL,
  actor_id    uuid        REFERENCES auth.users(id),
  actor_role  text,
  payload     jsonb       NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.delivery_events ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.delivery_otps (
  delivery_id   uuid        NOT NULL PRIMARY KEY REFERENCES public.deliveries(id) ON DELETE CASCADE,
  otp_code      text        NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL DEFAULT (now() + INTERVAL '30 minutes'),
  attempt_count integer     NOT NULL DEFAULT 0,
  driver_user_id uuid       REFERENCES auth.users(id)
);

CREATE TABLE IF NOT EXISTS public.order_status_history (
  id          uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  delivery_id uuid        NOT NULL REFERENCES public.deliveries(id) ON DELETE CASCADE,
  status      text        NOT NULL,
  changed_by  uuid        REFERENCES auth.users(id),
  notes       text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.order_status_history ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.delivery_pricing (
  id         uuid    NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  km_from    numeric NOT NULL,
  km_to      numeric NOT NULL,
  price      numeric NOT NULL,
  created_at timestamptz DEFAULT now()
);

ALTER TABLE public.delivery_pricing ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.delivery_zones (
  id         uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  name       text        NOT NULL,
  polygons   jsonb       NOT NULL DEFAULT '[]',
  km_ranges  jsonb       NOT NULL DEFAULT '[]',
  created_at timestamptz          DEFAULT now(),
  updated_at timestamptz          DEFAULT now()
);

ALTER TABLE public.delivery_zones ENABLE ROW LEVEL SECURITY;

-- ── 5. Payment tables ─────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.payment_intents (
  id                       uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id                  uuid        NOT NULL REFERENCES auth.users(id),
  delivery_id              uuid        REFERENCES public.deliveries(id),
  intent_type              text        NOT NULL DEFAULT 'card_save',
  amount_cents             integer     NOT NULL DEFAULT 100,
  paymob_order_id          text,
  paymob_transaction_id    text,
  status                   text        NOT NULL DEFAULT 'pending',
  return_to                text,
  created_at               timestamptz NOT NULL DEFAULT now(),
  refund_status            text,
  refunded_at              timestamptz,
  credit_applied           numeric              DEFAULT 0
);

ALTER TABLE public.payment_intents ENABLE ROW LEVEL SECURITY;

-- ── 6. Financial ledger tables ────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.driver_balance_transactions (
  id              uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  driver_user_id  uuid        NOT NULL REFERENCES auth.users(id),
  type            text        NOT NULL,
  amount          numeric     NOT NULL,
  delivery_id     uuid        REFERENCES public.deliveries(id),
  description     text,
  created_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.driver_balance_transactions ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.store_credit_ledger (
  id                             uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  store_user_id                  uuid        NOT NULL REFERENCES auth.users(id),
  store_id                       text        NOT NULL,
  transaction_type               text        NOT NULL CHECK (transaction_type IN (
    'cancellation_refund','order_payment','admin_adjustment_credit',
    'admin_adjustment_debit','correction','initial_balance','paymob_topup','credit_offset'
  )),
  amount                         numeric     NOT NULL,
  balance_before                 numeric     NOT NULL,
  balance_after                  numeric     NOT NULL CHECK (balance_after >= 0),
  related_delivery_id            uuid        REFERENCES public.deliveries(id),
  related_paymob_transaction_id  text,
  idempotency_key                text        NOT NULL UNIQUE,
  created_by                     uuid        REFERENCES auth.users(id),
  created_at                     timestamptz NOT NULL DEFAULT now(),
  notes                          text
);

ALTER TABLE public.store_credit_ledger ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.rider_earnings_review (
  id                  uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  delivery_id         uuid        NOT NULL REFERENCES public.deliveries(id),
  driver_user_id      uuid        NOT NULL REFERENCES auth.users(id),
  original_earning    numeric     NOT NULL DEFAULT 0,
  amount_under_review numeric     NOT NULL DEFAULT 0,
  final_approved_amount numeric,
  withheld_amount     numeric,
  review_status       text        NOT NULL DEFAULT 'pending' CHECK (review_status IN (
    'pending','approved_full','approved_partial','approved_none','appealed'
  )),
  review_reason       text        NOT NULL,
  reviewing_admin     uuid        REFERENCES auth.users(id),
  resolution_notes    text,
  appeal_status       text        CHECK (appeal_status IN ('none','requested','reviewed')),
  resolved_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.rider_earnings_review ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.store_refunds (
  id            uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  delivery_id   uuid        REFERENCES public.deliveries(id),
  store_user_id uuid        NOT NULL REFERENCES auth.users(id),
  amount        numeric     NOT NULL DEFAULT 0,
  reason        text,
  status        text        NOT NULL DEFAULT 'pending',
  created_at    timestamptz          DEFAULT now(),
  processed_at  timestamptz
);

ALTER TABLE public.store_refunds ENABLE ROW LEVEL SECURITY;

-- ── 7. Notification and broadcast tables ──────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.notifications (
  id          uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id     uuid        NOT NULL REFERENCES auth.users(id),
  title       text        NOT NULL,
  body        text        NOT NULL,
  type        text        NOT NULL DEFAULT 'info',
  delivery_id uuid        REFERENCES public.deliveries(id),
  is_read     boolean     NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS public.admin_broadcasts (
  id               uuid        NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  created_by       uuid        NOT NULL REFERENCES auth.users(id),
  title            text        NOT NULL,
  body             text        NOT NULL,
  audience         text        NOT NULL DEFAULT 'all',
  target_user_id   uuid        REFERENCES auth.users(id),
  send_at          timestamptz,
  status           text        NOT NULL DEFAULT 'pending',
  recipients_count integer     NOT NULL DEFAULT 0,
  error            text,
  sent_at          timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.admin_broadcasts ENABLE ROW LEVEL SECURITY;

-- ── 8. Core functions ─────────────────────────────────────────────────────────

-- Role-check helper (stable, security definer — used in RLS policies)
CREATE OR REPLACE FUNCTION public.has_role(_user_id uuid, _role public.app_role)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = 'public'
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.user_roles
    WHERE user_id = _user_id AND role = _role
  )
$$;

REVOKE ALL ON FUNCTION public.has_role(uuid, public.app_role) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.has_role(uuid, public.app_role) TO authenticated, service_role;

-- Haversine distance (immutable, security definer)
-- NOTE: returns double precision to match the remote authoritative definition.
-- Local migrations define this as RETURNS NUMERIC — both are compatible in SQL
-- because numeric and double precision coerce freely in arithmetic. The remote
-- definition is double precision; later CREATE OR REPLACE overrides this.
CREATE OR REPLACE FUNCTION public.haversine_km(
  lat1 double precision, lng1 double precision,
  lat2 double precision, lng2 double precision
)
RETURNS double precision
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = 'public'
AS $$
  SELECT 6371.0 * 2 * asin(sqrt(
    power(sin(radians(lat2 - lat1) / 2), 2) +
    cos(radians(lat1)) * cos(radians(lat2)) *
    power(sin(radians(lng2 - lng1) / 2), 2)
  ))
$$;

-- append_delivery_event — participants may call; admin may call (SECURITY DEFINER)
CREATE OR REPLACE FUNCTION public.append_delivery_event(
  p_delivery_id uuid,
  p_event_type  text,
  p_payload     jsonb DEFAULT '{}'
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public'
AS $$
DECLARE
  v_actor_id   uuid;
  v_actor_role text;
BEGIN
  v_actor_id := auth.uid();
  IF v_actor_id IS NULL THEN
    RAISE EXCEPTION 'Not authenticated' USING ERRCODE = '28000';
  END IF;

  SELECT role::text INTO v_actor_role
  FROM public.user_roles WHERE user_id = v_actor_id LIMIT 1;

  IF v_actor_role IS DISTINCT FROM 'admin' THEN
    IF NOT EXISTS (
      SELECT 1 FROM public.deliveries
      WHERE id = p_delivery_id
        AND (store_user_id = v_actor_id OR driver_user_id = v_actor_id)
    ) THEN
      RAISE EXCEPTION 'Not a participant in this delivery' USING ERRCODE = '42501';
    END IF;
  END IF;

  INSERT INTO public.delivery_events (delivery_id, event_type, actor_id, actor_role, payload)
  VALUES (p_delivery_id, p_event_type, v_actor_id, v_actor_role, p_payload);
END;
$$;

-- Privilege tightening for append_delivery_event is handled in
-- 20260620290000_notification_privileges.sql (REVOKE from PUBLIC).

-- Store-credit refund (SECURITY DEFINER — service_role callers only after privilege migration)
CREATE OR REPLACE FUNCTION public.apply_store_credit_refund(
  p_delivery_id    uuid,
  p_amount         numeric,
  p_idempotency_key text,
  p_notes          text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = 'public'
AS $$
DECLARE
  v_store_user_id UUID;
  v_store_id      TEXT;
  v_credit_before NUMERIC;
  v_credit_after  NUMERIC;
BEGIN
  SELECT sp.user_id, sp.store_id, sp.store_credit
  INTO v_store_user_id, v_store_id, v_credit_before
  FROM public.deliveries d
  JOIN public.store_profiles sp ON sp.user_id = d.store_user_id
  WHERE d.id = p_delivery_id
  FOR UPDATE OF sp;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'Delivery or store not found');
  END IF;
  IF p_amount <= 0 THEN
    RETURN jsonb_build_object('error', 'Refund amount must be positive');
  END IF;

  v_credit_after := v_credit_before + p_amount;

  UPDATE public.store_profiles
  SET store_credit = v_credit_after
  WHERE user_id = v_store_user_id;

  INSERT INTO public.store_credit_ledger (
    store_user_id, store_id, transaction_type,
    amount, balance_before, balance_after,
    related_delivery_id, idempotency_key, created_by, notes
  ) VALUES (
    v_store_user_id, v_store_id, 'cancellation_refund',
    p_amount, v_credit_before, v_credit_after,
    p_delivery_id, p_idempotency_key, NULL,
    COALESCE(p_notes, 'Cancellation refund')
  );

  RETURN jsonb_build_object(
    'success', true,
    'refunded', p_amount,
    'balance_after', v_credit_after
  );
EXCEPTION
  WHEN unique_violation THEN
    RETURN jsonb_build_object('error', 'Duplicate refund: this delivery has already been refunded via store credit');
END;
$$;

-- Privilege tightening for apply_store_credit_refund is handled in
-- 20260620330000_credit_refund_rpc_local.sql (REVOKE from PUBLIC).

-- ── 9. RLS policies (foundational tables) ────────────────────────────────────
-- PostgreSQL does not support CREATE POLICY IF NOT EXISTS.
-- Pattern: DROP IF EXISTS then CREATE — idempotent and safe on fresh DB.

-- profiles
DROP POLICY IF EXISTS "Users can read own profile"   ON public.profiles;
DROP POLICY IF EXISTS "Users can insert own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
DROP POLICY IF EXISTS "Admins can read all profiles" ON public.profiles;
CREATE POLICY "Users can read own profile"   ON public.profiles FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "Users can insert own profile" ON public.profiles FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users can update own profile" ON public.profiles FOR UPDATE USING (auth.uid() = user_id);
CREATE POLICY "Admins can read all profiles" ON public.profiles FOR SELECT USING (has_role(auth.uid(), 'admin'));

-- user_roles
DROP POLICY IF EXISTS "Users can read own roles"            ON public.user_roles;
DROP POLICY IF EXISTS "Users can insert own non-admin role" ON public.user_roles;
DROP POLICY IF EXISTS "Admins can manage all roles"         ON public.user_roles;
CREATE POLICY "Users can read own roles"            ON public.user_roles FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "Users can insert own non-admin role" ON public.user_roles FOR INSERT WITH CHECK (auth.uid() = user_id AND role IN ('store','driver'));
CREATE POLICY "Admins can manage all roles"         ON public.user_roles FOR ALL USING (has_role(auth.uid(), 'admin'));

-- store_profiles
DROP POLICY IF EXISTS "Store users can read own store"   ON public.store_profiles;
DROP POLICY IF EXISTS "Store users can insert own store" ON public.store_profiles;
DROP POLICY IF EXISTS "Store users can update own store" ON public.store_profiles;
DROP POLICY IF EXISTS "Admins can read all stores"       ON public.store_profiles;
CREATE POLICY "Store users can read own store"   ON public.store_profiles FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "Store users can insert own store" ON public.store_profiles FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Store users can update own store" ON public.store_profiles FOR UPDATE USING (auth.uid() = user_id);
CREATE POLICY "Admins can read all stores"       ON public.store_profiles FOR SELECT USING (has_role(auth.uid(), 'admin'));

-- driver_profiles
DROP POLICY IF EXISTS "Drivers can read own profile"   ON public.driver_profiles;
DROP POLICY IF EXISTS "Drivers can insert own profile" ON public.driver_profiles;
DROP POLICY IF EXISTS "Drivers can update own profile" ON public.driver_profiles;
DROP POLICY IF EXISTS "Admins can manage all drivers"  ON public.driver_profiles;
CREATE POLICY "Drivers can read own profile"   ON public.driver_profiles FOR SELECT USING (auth.uid() = user_id);
CREATE POLICY "Drivers can insert own profile" ON public.driver_profiles FOR INSERT WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Drivers can update own profile" ON public.driver_profiles FOR UPDATE USING (auth.uid() = user_id);
CREATE POLICY "Admins can manage all drivers"  ON public.driver_profiles FOR ALL USING (has_role(auth.uid(), 'admin'));

-- deliveries
DROP POLICY IF EXISTS "Store users can read own deliveries"      ON public.deliveries;
DROP POLICY IF EXISTS "Store users can create deliveries"        ON public.deliveries;
DROP POLICY IF EXISTS "Stores can update own pending deliveries" ON public.deliveries;
DROP POLICY IF EXISTS "Drivers can read assigned deliveries"     ON public.deliveries;
DROP POLICY IF EXISTS "Drivers can see pending deliveries"       ON public.deliveries;
DROP POLICY IF EXISTS "Drivers can update assigned deliveries"   ON public.deliveries;
DROP POLICY IF EXISTS "Admins can manage all deliveries"         ON public.deliveries;
CREATE POLICY "Store users can read own deliveries"      ON public.deliveries FOR SELECT USING (auth.uid() = store_user_id);
CREATE POLICY "Store users can create deliveries"        ON public.deliveries FOR INSERT WITH CHECK (auth.uid() = store_user_id);
CREATE POLICY "Stores can update own pending deliveries" ON public.deliveries FOR UPDATE USING (auth.uid() = store_user_id);
CREATE POLICY "Drivers can read assigned deliveries"     ON public.deliveries FOR SELECT USING (auth.uid() = driver_user_id);
CREATE POLICY "Drivers can see pending deliveries"       ON public.deliveries FOR SELECT USING (status = 'finding_driver' AND has_role(auth.uid(), 'driver'));
CREATE POLICY "Drivers can update assigned deliveries"   ON public.deliveries FOR UPDATE USING (auth.uid() = driver_user_id);
CREATE POLICY "Admins can manage all deliveries"         ON public.deliveries FOR ALL USING (has_role(auth.uid(), 'admin'));

-- delivery_events
DROP POLICY IF EXISTS "Participants can read delivery events" ON public.delivery_events;
DROP POLICY IF EXISTS "Admins manage delivery events"        ON public.delivery_events;
CREATE POLICY "Participants can read delivery events" ON public.delivery_events FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.deliveries d WHERE d.id = delivery_events.delivery_id AND (d.store_user_id = auth.uid() OR d.driver_user_id = auth.uid())));
CREATE POLICY "Admins manage delivery events" ON public.delivery_events FOR ALL TO authenticated USING (has_role(auth.uid(), 'admin'));

-- notifications
DROP POLICY IF EXISTS "Users can read own notifications"    ON public.notifications;
DROP POLICY IF EXISTS "Users can update own notifications"  ON public.notifications;
DROP POLICY IF EXISTS "Admins can manage all notifications" ON public.notifications;
CREATE POLICY "Users can read own notifications"    ON public.notifications FOR SELECT TO authenticated USING (auth.uid() = user_id);
CREATE POLICY "Users can update own notifications"  ON public.notifications FOR UPDATE TO authenticated USING (auth.uid() = user_id);
CREATE POLICY "Admins can manage all notifications" ON public.notifications FOR ALL TO authenticated USING (has_role(auth.uid(), 'admin'));

-- order_status_history
DROP POLICY IF EXISTS "Delivery participants can read status history" ON public.order_status_history;
CREATE POLICY "Delivery participants can read status history" ON public.order_status_history FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.deliveries d WHERE d.id = order_status_history.delivery_id AND (d.store_user_id = auth.uid() OR d.driver_user_id = auth.uid())) OR has_role(auth.uid(), 'admin'));

-- store_credit_ledger
DROP POLICY IF EXISTS "Stores can read own ledger"        ON public.store_credit_ledger;
DROP POLICY IF EXISTS "Admins can read all ledger entries" ON public.store_credit_ledger;
CREATE POLICY "Stores can read own ledger"        ON public.store_credit_ledger FOR SELECT USING (auth.uid() = store_user_id);
CREATE POLICY "Admins can read all ledger entries" ON public.store_credit_ledger FOR SELECT USING (has_role(auth.uid(), 'admin'));

-- rider_earnings_review
DROP POLICY IF EXISTS "Riders can read own earnings reviews" ON public.rider_earnings_review;
DROP POLICY IF EXISTS "Admins manage earnings reviews"       ON public.rider_earnings_review;
CREATE POLICY "Riders can read own earnings reviews" ON public.rider_earnings_review FOR SELECT TO authenticated USING (driver_user_id = auth.uid());
CREATE POLICY "Admins manage earnings reviews"       ON public.rider_earnings_review FOR ALL TO authenticated USING (has_role(auth.uid(), 'admin'));

-- ── 10. Indexes ───────────────────────────────────────────────────────────────

CREATE INDEX IF NOT EXISTS idx_deliveries_store_user_id  ON public.deliveries(store_user_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_driver_user_id ON public.deliveries(driver_user_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_status         ON public.deliveries(status);
CREATE INDEX IF NOT EXISTS idx_delivery_events_delivery  ON public.delivery_events(delivery_id);
CREATE INDEX IF NOT EXISTS idx_notifications_user        ON public.notifications(user_id);
CREATE INDEX IF NOT EXISTS idx_order_status_delivery     ON public.order_status_history(delivery_id);
CREATE INDEX IF NOT EXISTS idx_store_credit_store_user   ON public.store_credit_ledger(store_user_id);
CREATE INDEX IF NOT EXISTS idx_rider_earnings_delivery   ON public.rider_earnings_review(delivery_id);
CREATE INDEX IF NOT EXISTS idx_driver_balance_driver     ON public.driver_balance_transactions(driver_user_id);
