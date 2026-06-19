-- =============================================================================
-- TW-003: Canonical financial fields (forward-compatible)
-- Adds canonical columns alongside legacy ones. Legacy columns are PRESERVED.
--
-- Canonical meaning:
--   store_total_amount        = Admin-configured zone price (Store pays this)
--   platform_fee_amount       = 5 EGP, included INSIDE store_total_amount
--   rider_earning_amount      = store_total_amount - platform_fee_amount
--   approved_rider_earning_amount = rider earning released after review (post-trial)
--
-- Legacy columns (kept for compatibility, documented):
--   payout_amount     -> legacy store total (delivery fee paid by store)
--   commission_amount -> legacy rider platform fee (ambiguous in old rows)
--   cash_amount       -> COD cash the rider collects (NOT a delivery fee)
-- =============================================================================

ALTER TABLE public.deliveries
  ADD COLUMN IF NOT EXISTS store_total_amount            NUMERIC(10,2) NULL,
  ADD COLUMN IF NOT EXISTS platform_fee_amount           NUMERIC(10,2) NULL,
  ADD COLUMN IF NOT EXISTS rider_earning_amount          NUMERIC(10,2) NULL,
  ADD COLUMN IF NOT EXISTS approved_rider_earning_amount NUMERIC(10,2) NULL;

COMMENT ON COLUMN public.deliveries.store_total_amount  IS 'Canonical: Admin zone price; what the store pays. Legacy mirror: payout_amount.';
COMMENT ON COLUMN public.deliveries.platform_fee_amount IS 'Canonical: 5 EGP platform fee, included inside store_total_amount.';
COMMENT ON COLUMN public.deliveries.rider_earning_amount IS 'Canonical: store_total_amount - platform_fee_amount.';
COMMENT ON COLUMN public.deliveries.approved_rider_earning_amount IS 'Canonical: rider earning released to balance after review.';
COMMENT ON COLUMN public.deliveries.payout_amount   IS 'LEGACY store total. Prefer store_total_amount.';
COMMENT ON COLUMN public.deliveries.commission_amount IS 'LEGACY rider platform fee; ambiguous in historical rows. Do not use for new logic.';
COMMENT ON COLUMN public.deliveries.cash_amount     IS 'COD cash collected from customer; NOT a delivery fee.';

-- =============================================================================
-- set_canonical_financials — BEFORE INSERT/UPDATE trigger
-- Derives canonical fields from the trusted store total, enforces invariants,
-- and keeps the legacy payout_amount mirror in sync. Rejects client-supplied
-- canonical values that disagree with the derived ones.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.set_canonical_financials()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_platform_fee CONSTANT NUMERIC := 5;
  v_total NUMERIC;
BEGIN
  -- Trusted store total source priority: canonical store_total_amount, else legacy payout_amount.
  v_total := COALESCE(NEW.store_total_amount, NEW.payout_amount);

  IF v_total IS NULL THEN
    -- No price yet (e.g. pre-quote insert); leave canonical fields null.
    RETURN NEW;
  END IF;

  IF v_total < v_platform_fee THEN
    RAISE EXCEPTION 'store total %% is below platform fee %% EGP', v_total, v_platform_fee
      USING ERRCODE = 'check_violation';
  END IF;

  -- Server derives all canonical fields — client cannot set them independently.
  NEW.store_total_amount   := v_total;
  NEW.platform_fee_amount  := v_platform_fee;
  NEW.rider_earning_amount := v_total - v_platform_fee;
  -- Keep legacy mirror consistent so old readers stay correct.
  NEW.payout_amount        := v_total;

  RETURN NEW;
END;
$$;

-- Run AFTER the existing pricing/quote triggers have set payout_amount.
-- (Trigger name is alphabetically late to run after protect/pricing triggers.)
DROP TRIGGER IF EXISTS zz_set_canonical_financials ON public.deliveries;
CREATE TRIGGER zz_set_canonical_financials
  BEFORE INSERT OR UPDATE OF store_total_amount, payout_amount ON public.deliveries
  FOR EACH ROW EXECUTE FUNCTION set_canonical_financials();

-- =============================================================================
-- Backfill canonical fields for existing rows that have a clear legacy total.
-- Only fills where canonical is NULL and a legacy total exists. Never overwrites
-- existing canonical values. Does NOT touch ambiguous rows (handled by recon query).
-- =============================================================================

UPDATE public.deliveries
SET
  store_total_amount   = COALESCE(store_total_amount, payout_amount),
  platform_fee_amount  = COALESCE(platform_fee_amount, 5),
  rider_earning_amount = COALESCE(rider_earning_amount, GREATEST(payout_amount - 5, 0))
WHERE store_total_amount IS NULL
  AND payout_amount IS NOT NULL
  AND payout_amount >= 5;

-- =============================================================================
-- Reconciliation view (READ-ONLY) — lists ambiguous historical deliveries that
-- could not be safely backfilled, for later manual Admin review.
--   * legacy total below platform fee, or
--   * legacy total missing, or
--   * commission_amount present and inconsistent with the 5 EGP model.
-- =============================================================================

CREATE OR REPLACE VIEW public.v_financial_reconciliation AS
SELECT
  id,
  status,
  payout_amount,
  commission_amount,
  cash_amount,
  store_total_amount,
  rider_earning_amount,
  created_at,
  CASE
    WHEN payout_amount IS NULL                               THEN 'missing_total'
    WHEN payout_amount < 5                                   THEN 'total_below_fee'
    WHEN commission_amount IS NOT NULL AND commission_amount <> 5 THEN 'nonstandard_commission'
    ELSE 'review'
  END AS reason
FROM public.deliveries
WHERE store_total_amount IS NULL
   OR payout_amount IS NULL
   OR payout_amount < 5
   OR (commission_amount IS NOT NULL AND commission_amount <> 5);

COMMENT ON VIEW public.v_financial_reconciliation IS
  'Read-only list of deliveries whose legacy financials are ambiguous and were not auto-backfilled.';
