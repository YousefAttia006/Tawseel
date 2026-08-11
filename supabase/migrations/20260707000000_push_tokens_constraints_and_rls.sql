-- Migration: push token storage hardening
-- Date: 2026-07-07
--
-- Purpose (idempotent — safe to run whether or not objects already exist):
--   1. Guarantee `device_tokens` has the columns the app upserts.
--   2. Guarantee a UNIQUE constraint on (user_id, token) so the app's
--      `upsert(..., { onConflict: 'user_id,token' })` works instead of silently
--      failing / inserting duplicates.
--   3. Guarantee RLS so authenticated users can manage ONLY their own token
--      rows. (The send-push edge function uses the service role, which bypasses
--      RLS, so notification delivery is unaffected.)
--   4. Guarantee `anonymous_device_tokens` exists with safe RLS, since the
--      client and the send-push `all_devices` path both reference it but no
--      migration previously created it.
--
-- This migration intentionally uses IF NOT EXISTS / DROP POLICY IF EXISTS /
-- guarded DO blocks so it never errors on an already-partially-applied schema.

-- ── device_tokens ────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS public.device_tokens (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  token      text NOT NULL,
  platform   text NOT NULL DEFAULT 'unknown',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Columns (in case the table pre-existed without one of them).
ALTER TABLE public.device_tokens ADD COLUMN IF NOT EXISTS user_id    uuid;
ALTER TABLE public.device_tokens ADD COLUMN IF NOT EXISTS token      text;
ALTER TABLE public.device_tokens ADD COLUMN IF NOT EXISTS platform   text;
ALTER TABLE public.device_tokens ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE public.device_tokens ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

-- UNIQUE (user_id, token): only add if no unique constraint/index already
-- covers exactly those two columns, to avoid creating a duplicate.
DO $$
DECLARE
  has_unique boolean;
BEGIN
  SELECT EXISTS (
    SELECT 1
    FROM pg_constraint c
    WHERE c.conrelid = 'public.device_tokens'::regclass
      AND c.contype = 'u'
      AND (
        SELECT array_agg(att.attname::text ORDER BY att.attname)
        FROM unnest(c.conkey) k
        JOIN pg_attribute att ON att.attrelid = c.conrelid AND att.attnum = k
      ) = ARRAY['token','user_id']::text[]
  ) INTO has_unique;

  IF NOT has_unique THEN
    -- Clean up any duplicate (user_id, token) rows first so the constraint can
    -- be created; keep the most recently updated row per pair (ties broken by
    -- created_at, then id, for a fully deterministic choice — NOT physical
    -- row position, which has no relation to recency).
    DELETE FROM public.device_tokens d
    WHERE d.id NOT IN (
      SELECT DISTINCT ON (user_id, token) id
      FROM public.device_tokens
      ORDER BY user_id, token, updated_at DESC, created_at DESC, id DESC
    );

    ALTER TABLE public.device_tokens
      ADD CONSTRAINT device_tokens_user_id_token_key UNIQUE (user_id, token);
  END IF;
END $$;

ALTER TABLE public.device_tokens ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "device_tokens_select_own" ON public.device_tokens;
CREATE POLICY "device_tokens_select_own" ON public.device_tokens
  FOR SELECT TO authenticated USING (user_id = auth.uid());

DROP POLICY IF EXISTS "device_tokens_insert_own" ON public.device_tokens;
CREATE POLICY "device_tokens_insert_own" ON public.device_tokens
  FOR INSERT TO authenticated WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS "device_tokens_update_own" ON public.device_tokens;
CREATE POLICY "device_tokens_update_own" ON public.device_tokens
  FOR UPDATE TO authenticated USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS "device_tokens_delete_own" ON public.device_tokens;
CREATE POLICY "device_tokens_delete_own" ON public.device_tokens
  FOR DELETE TO authenticated USING (user_id = auth.uid());

-- ── anonymous_device_tokens ──────────────────────────────────────────────────
-- Pre-login device tokens (no account linkage). Only the service role may READ
-- them (for broadcasts); anon/authenticated may only upsert their own token.

CREATE TABLE IF NOT EXISTS public.anonymous_device_tokens (
  token      text PRIMARY KEY,
  platform   text NOT NULL DEFAULT 'unknown',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.anonymous_device_tokens ADD COLUMN IF NOT EXISTS platform   text;
ALTER TABLE public.anonymous_device_tokens ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE public.anonymous_device_tokens ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

ALTER TABLE public.anonymous_device_tokens ENABLE ROW LEVEL SECURITY;

-- Anyone (anon or authenticated) may register/refresh a device token pre-login.
DROP POLICY IF EXISTS "anon_device_tokens_insert" ON public.anonymous_device_tokens;
CREATE POLICY "anon_device_tokens_insert" ON public.anonymous_device_tokens
  FOR INSERT TO anon, authenticated WITH CHECK (true);

DROP POLICY IF EXISTS "anon_device_tokens_update" ON public.anonymous_device_tokens;
CREATE POLICY "anon_device_tokens_update" ON public.anonymous_device_tokens
  FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);

-- No SELECT/DELETE policy for anon/authenticated → reads are service-role only.
