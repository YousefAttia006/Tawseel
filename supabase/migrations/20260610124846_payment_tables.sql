-- Migration: payment_tables
-- Remote version: 20260610124846
-- Originally applied via Supabase MCP. The core payment tables already exist in
-- the baseline; the one column missing locally is payment_intents.currency, which
-- process_paymob_payment relies on. Add it idempotently for remote parity.
ALTER TABLE public.payment_intents
  ADD COLUMN IF NOT EXISTS currency   text        NOT NULL DEFAULT 'EGP',
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
