-- =============================================================================
-- Migration: FPD-003 — pre-OTP customer privacy (close direct-SELECT hole)
-- Version  : 20260621010000
-- Forward-only corrective migration.
--
-- Problem: the safe RPCs (get_active_delivery_safe, get_delivery_offers) already
-- mask customer PII, but Riders could bypass them by directly selecting full
-- delivery rows:
--   * "Drivers can see pending deliveries" exposed customer_phone, exact dropoff
--     address/coordinates and private notes of EVERY finding_driver order to ANY
--     browsing driver.
--   * "Drivers can read assigned deliveries" exposed the same fields to the
--     assigned rider BEFORE pickup-OTP verification.
--
-- Fix: remove direct row access for those pre-OTP cases. Riders read pre-OTP data
-- only through the SECURITY DEFINER safe RPCs (which bypass RLS as owner). Direct
-- row SELECT is allowed only once the rider is post-pickup for their own order
-- (picked_up / en_route / delivered) or the order is terminal (cancelled).
--
-- The app already reads pre-OTP data exclusively via get_active_delivery_safe and
-- get_delivery_offers, and restart recovery already calls get_active_delivery_safe
-- on mount — so this change adds no new product behavior, only closes the hole.
-- =============================================================================

-- 1. Remove the offers leak — offers are served only by get_delivery_offers RPC,
--    which returns a truncated dropoff area and no customer PII.
DROP POLICY IF EXISTS "Drivers can see pending deliveries" ON public.deliveries;

-- 2. Restrict the assigned-rider direct read to post-pickup / terminal states.
--    Pre-pickup (driver_accepted, arriving_pickup) is reachable only through
--    get_active_delivery_safe, which masks customer_phone, exact dropoff
--    address/coordinates and notes.
DROP POLICY IF EXISTS "Drivers can read assigned deliveries" ON public.deliveries;
CREATE POLICY "Drivers read assigned deliveries post-pickup"
ON public.deliveries FOR SELECT TO authenticated
USING (
  auth.uid() = driver_user_id
  AND status::text IN ('picked_up', 'en_route', 'delivered', 'cancelled')
);

COMMENT ON POLICY "Drivers read assigned deliveries post-pickup" ON public.deliveries IS
  'FPD-003: assigned riders may directly read their delivery rows only after pickup '
  '(picked_up/en_route/delivered) or once cancelled. Pre-pickup data is served only '
  'by SECURITY DEFINER safe RPCs (get_active_delivery_safe, get_delivery_offers) '
  'which mask customer phone, exact destination address/coordinates and private notes.';
