-- Migration: block_driver_direct_picked_up_write
-- Applied via Supabase MCP on 2026-06-19.
-- Prevents drivers from bypassing OTP by directly writing status = 'picked_up'.
-- Full SQL reproduced below for local record.

DROP POLICY IF EXISTS "Drivers can update assigned deliveries" ON public.deliveries;

CREATE POLICY "Drivers can update assigned deliveries"
ON public.deliveries
FOR UPDATE
TO authenticated
USING  (auth.uid() = driver_user_id)
WITH CHECK (
  auth.uid() = driver_user_id
  AND status::text <> 'picked_up'
);
