-- =============================================================================
-- Migration: payment_intents column parity fix
-- Version  : 20260621080000
-- Forward-only corrective migration.
--
-- Context:
--   20260610124846_payment_tables was applied remotely as a stub (no-op).
--   The two columns it was meant to add (currency, updated_at) never landed
--   on the remote payment_intents table. All NEW-FORWARD functions that SET
--   payment_intents.updated_at or read payment_intents.currency were created
--   as PL/pgSQL bodies (column validation deferred to call time), so migration
--   ordering is safe — but the columns must exist before any real payment call.
-- =============================================================================

ALTER TABLE public.payment_intents
  ADD COLUMN IF NOT EXISTS currency    text        NOT NULL DEFAULT 'EGP',
  ADD COLUMN IF NOT EXISTS updated_at  timestamptz NOT NULL DEFAULT now();
