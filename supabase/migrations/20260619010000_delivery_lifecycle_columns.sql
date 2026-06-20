-- Delivery lifecycle: ETA columns, geofence timestamps, store response,
-- rider earnings review table, and delivery events log.

-- 1. New columns on deliveries
ALTER TABLE public.deliveries
  ADD COLUMN IF NOT EXISTS expected_pickup_at     timestamptz,
  ADD COLUMN IF NOT EXISTS pickup_grace_deadline  timestamptz,
  ADD COLUMN IF NOT EXISTS arrived_pickup_at      timestamptz,
  ADD COLUMN IF NOT EXISTS pickup_eta_seconds     int,
  ADD COLUMN IF NOT EXISTS store_response         text CHECK (store_response IN ('arrived','not_arrived','order_not_ready')),
  ADD COLUMN IF NOT EXISTS store_response_at      timestamptz,
  ADD COLUMN IF NOT EXISTS store_delay_started_at timestamptz,
  ADD COLUMN IF NOT EXISTS expected_dropoff_at    timestamptz,
  ADD COLUMN IF NOT EXISTS dropoff_grace_deadline timestamptz,
  ADD COLUMN IF NOT EXISTS arrived_dropoff_at     timestamptz,
  ADD COLUMN IF NOT EXISTS dropoff_eta_seconds    int;

-- 2. Rider earnings review table
CREATE TABLE IF NOT EXISTS public.rider_earnings_review (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id           uuid NOT NULL REFERENCES public.deliveries(id) ON DELETE CASCADE,
  driver_user_id        uuid NOT NULL REFERENCES auth.users(id),
  original_earning      numeric NOT NULL DEFAULT 0,
  amount_under_review   numeric NOT NULL DEFAULT 0,
  final_approved_amount numeric,
  withheld_amount       numeric GENERATED ALWAYS AS (
    CASE WHEN final_approved_amount IS NOT NULL
         THEN GREATEST(0, amount_under_review - final_approved_amount)
         ELSE NULL END
  ) STORED,
  review_status   text NOT NULL DEFAULT 'pending'
    CHECK (review_status IN ('pending','approved_full','approved_partial','approved_none','appealed')),
  review_reason   text NOT NULL,
  reviewing_admin uuid REFERENCES auth.users(id),
  resolution_notes text,
  appeal_status   text CHECK (appeal_status IN ('none','requested','reviewed')),
  resolved_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.rider_earnings_review ENABLE ROW LEVEL SECURITY;

-- Rider can read their own reviews
DROP POLICY IF EXISTS "Riders can read own earnings reviews" ON public.rider_earnings_review;
CREATE POLICY "Riders can read own earnings reviews"
ON public.rider_earnings_review FOR SELECT TO authenticated
USING (driver_user_id = auth.uid());

-- Admin manages all
DROP POLICY IF EXISTS "Admins manage earnings reviews" ON public.rider_earnings_review;
CREATE POLICY "Admins manage earnings reviews"
ON public.rider_earnings_review FOR ALL TO authenticated
USING  (public.has_role(auth.uid(), 'admin'::app_role))
WITH CHECK (public.has_role(auth.uid(), 'admin'::app_role));

-- 3. Immutable delivery events log
CREATE TABLE IF NOT EXISTS public.delivery_events (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  delivery_id  uuid NOT NULL REFERENCES public.deliveries(id) ON DELETE CASCADE,
  event_type   text NOT NULL,
  actor_id     uuid REFERENCES auth.users(id),
  actor_role   text,
  payload      jsonb NOT NULL DEFAULT '{}',
  created_at   timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.delivery_events ENABLE ROW LEVEL SECURITY;

-- Store and driver can read events for their delivery
DROP POLICY IF EXISTS "Participants can read delivery events" ON public.delivery_events;
CREATE POLICY "Participants can read delivery events"
ON public.delivery_events FOR SELECT TO authenticated
USING (EXISTS (
  SELECT 1 FROM public.deliveries d
  WHERE d.id = delivery_events.delivery_id
    AND (d.store_user_id = auth.uid() OR d.driver_user_id = auth.uid())
));

-- Admin manages all
DROP POLICY IF EXISTS "Admins manage delivery events" ON public.delivery_events;
CREATE POLICY "Admins manage delivery events"
ON public.delivery_events FOR ALL TO authenticated
USING  (public.has_role(auth.uid(), 'admin'::app_role))
WITH CHECK (public.has_role(auth.uid(), 'admin'::app_role));

-- No one can update or delete an event (immutable append-only)
-- Inserts happen only via SECURITY DEFINER functions below.
REVOKE INSERT, UPDATE, DELETE ON public.delivery_events FROM authenticated;

-- 4. Append-only event writer (SECURITY DEFINER)
CREATE OR REPLACE FUNCTION public.append_delivery_event(
  p_delivery_id uuid,
  p_event_type  text,
  p_payload     jsonb DEFAULT '{}'
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.delivery_events (delivery_id, event_type, actor_id, actor_role, payload)
  SELECT
    p_delivery_id,
    p_event_type,
    auth.uid(),
    (SELECT r.role::text FROM user_roles r WHERE r.user_id = auth.uid() LIMIT 1),
    p_payload;
END;
$$;

GRANT EXECUTE ON FUNCTION public.append_delivery_event(uuid, text, jsonb) TO authenticated;

-- 5. Admin-only function to resolve earnings review
CREATE OR REPLACE FUNCTION public.resolve_earnings_review(
  p_review_id           uuid,
  p_decision            text,    -- 'approved_full' | 'approved_partial' | 'approved_none'
  p_final_amount        numeric, -- 0..original_earning
  p_resolution_notes    text
)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_review public.rider_earnings_review%ROWTYPE;
  v_delta  numeric;
BEGIN
  -- Admin only
  IF NOT public.has_role(auth.uid(), 'admin'::app_role) THEN
    RETURN 'unauthorized';
  END IF;

  SELECT * INTO v_review FROM public.rider_earnings_review WHERE id = p_review_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF v_review.review_status <> 'pending' AND v_review.review_status <> 'appealed' THEN
    RETURN 'already_resolved';
  END IF;
  IF p_decision NOT IN ('approved_full','approved_partial','approved_none') THEN
    RETURN 'invalid_decision';
  END IF;
  IF p_final_amount < 0 OR p_final_amount > v_review.amount_under_review THEN
    RETURN 'invalid_amount';
  END IF;

  -- Apply financial delta: release approved amount to driver balance
  v_delta := p_final_amount;
  IF v_delta > 0 THEN
    UPDATE public.driver_profiles
       SET balance = balance + v_delta
     WHERE user_id = v_review.driver_user_id;

    INSERT INTO public.driver_balance_transactions
      (driver_user_id, type, amount, delivery_id, description)
    VALUES
      (v_review.driver_user_id, 'review_release', v_delta, v_review.delivery_id,
       'Earnings review resolved by admin');
  END IF;

  -- Mark review resolved (idempotent: guard was on status <> resolved above)
  UPDATE public.rider_earnings_review SET
    review_status        = p_decision,
    final_approved_amount = p_final_amount,
    resolution_notes     = p_resolution_notes,
    reviewing_admin      = auth.uid(),
    resolved_at          = now(),
    updated_at           = now()
  WHERE id = p_review_id;

  -- Append immutable event
  INSERT INTO public.delivery_events (delivery_id, event_type, actor_id, actor_role, payload)
  VALUES (v_review.delivery_id, 'earnings_review_resolved', auth.uid(), 'admin',
    jsonb_build_object(
      'review_id',    p_review_id,
      'decision',     p_decision,
      'final_amount', p_final_amount,
      'notes',        p_resolution_notes
    ));

  RETURN 'ok';
END;
$$;

GRANT EXECUTE ON FUNCTION public.resolve_earnings_review(uuid, text, numeric, text) TO authenticated;
