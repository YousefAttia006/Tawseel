-- =============================================================================
-- Migration: SEC-003 — email OTP brute-force lockout support
-- Version  : 20260623000000
--
-- The admin password-recovery flow (Tawseel-Admin → send-otp Edge Function,
-- action 'verify_email') had no per-OTP attempt counter, so a 6-digit email OTP
-- could be brute-forced within its 5-minute TTL. This adds an attempt counter
-- that the send-otp function increments on each wrong code and locks at 5.
--
-- Purely additive: existing rows default to 0; send-otp insert path is
-- unaffected (column has a default). No existing behaviour changes.
-- =============================================================================
ALTER TABLE public.email_otps
  ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0;
