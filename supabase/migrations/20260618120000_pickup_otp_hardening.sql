-- Pickup OTP hardening
-- Adds expiry, attempt limiting, driver binding, and auto-generation on arrival.

-- 1. Enhance delivery_otps with security columns
ALTER TABLE public.delivery_otps
  ADD COLUMN IF NOT EXISTS expires_at    timestamptz NOT NULL DEFAULT (now() + interval '30 minutes'),
  ADD COLUMN IF NOT EXISTS attempt_count int         NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS driver_user_id uuid       REFERENCES auth.users(id);

-- Backfill expires_at for existing rows that have the default (now + 30m is fine)
UPDATE public.delivery_otps SET expires_at = created_at + interval '30 minutes' WHERE expires_at IS NULL;

-- 2. Auto-generate OTP when driver marks 'arriving_pickup'
CREATE OR REPLACE FUNCTION public.trigger_generate_pickup_otp()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_otp text;
BEGIN
  IF NEW.status = 'arriving_pickup' AND OLD.status IS DISTINCT FROM 'arriving_pickup' THEN
    -- 6-digit zero-padded random code
    v_otp := lpad((floor(random() * 1000000))::int::text, 6, '0');

    INSERT INTO public.delivery_otps (delivery_id, otp_code, expires_at, attempt_count, driver_user_id)
    VALUES (
      NEW.id,
      v_otp,
      now() + interval '30 minutes',
      0,
      NEW.driver_user_id
    )
    ON CONFLICT (delivery_id) DO UPDATE SET
      otp_code      = v_otp,
      expires_at    = now() + interval '30 minutes',
      attempt_count = 0,
      driver_user_id = NEW.driver_user_id,
      created_at    = now();
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_delivery_arriving_pickup ON public.deliveries;
CREATE TRIGGER on_delivery_arriving_pickup
AFTER UPDATE ON public.deliveries
FOR EACH ROW EXECUTE FUNCTION public.trigger_generate_pickup_otp();

-- 3. Verify OTP — called by driver; advances status atomically on success
CREATE OR REPLACE FUNCTION public.verify_pickup_otp(p_delivery_id uuid, p_otp_code text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row record;
BEGIN
  SELECT * INTO v_row FROM public.delivery_otps WHERE delivery_id = p_delivery_id FOR UPDATE;

  IF NOT FOUND                                   THEN RETURN 'not_found';    END IF;
  IF v_row.driver_user_id IS DISTINCT FROM auth.uid() THEN RETURN 'unauthorized'; END IF;
  IF v_row.expires_at < now()                    THEN RETURN 'expired';      END IF;
  IF v_row.attempt_count >= 5                    THEN RETURN 'locked';       END IF;

  IF trim(v_row.otp_code) = trim(p_otp_code) THEN
    -- Advance delivery status atomically
    UPDATE public.deliveries
       SET status = 'picked_up',
           picked_up_at = now(),
           store_confirmed_handover = true
     WHERE id = p_delivery_id
       AND status = 'arriving_pickup';

    INSERT INTO public.order_status_history (delivery_id, status, changed_by)
    VALUES (p_delivery_id, 'picked_up', auth.uid());

    DELETE FROM public.delivery_otps WHERE delivery_id = p_delivery_id;
    RETURN 'ok';
  ELSE
    UPDATE public.delivery_otps
       SET attempt_count = attempt_count + 1
     WHERE delivery_id = p_delivery_id;
    RETURN 'wrong_code';
  END IF;
END;
$$;

-- Grant execute to authenticated users (drivers call this)
GRANT EXECUTE ON FUNCTION public.verify_pickup_otp(uuid, text) TO authenticated;

-- 4. Drivers may NOT read delivery_otps directly (no SELECT policy for driver role)
--    Store SELECT policy already exists from prior migration.
--    Ensure no INSERT/UPDATE policy exists for regular authenticated users.
DROP POLICY IF EXISTS "Drivers can insert OTP" ON public.delivery_otps;
DROP POLICY IF EXISTS "Drivers can update OTP" ON public.delivery_otps;
