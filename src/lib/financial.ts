/**
 * Canonical Tawseel financial model — single source of truth for the frontend.
 *
 * Rules (confirmed product spec):
 *   store_total_amount   = Admin-configured zone price (what the Store pays)
 *   platform_fee_amount  = 5 EGP, included INSIDE the store total (never added on top)
 *   rider_earning_amount = store_total_amount - platform_fee_amount
 *
 * Invariants:
 *   - Store total must never be displayed as Rider earnings.
 *   - A store total below the platform fee is invalid.
 *   - Rider earning is never negative.
 *
 * Legacy columns and their canonical meaning:
 *   - payout_amount    → legacy name for store_total_amount (delivery fee paid by store)
 *   - commission_amount→ legacy rider platform fee charged to the rider; ambiguous in old rows
 *   - cash_amount      → COD cash the rider collects from the customer (NOT a delivery fee)
 */

export const PLATFORM_FEE_EGP = 5;

/** A delivery row that may carry canonical and/or legacy financial fields. */
export interface DeliveryFinancials {
  store_total_amount?: number | null;
  platform_fee_amount?: number | null;
  rider_earning_amount?: number | null;
  /** legacy */
  payout_amount?: number | null;
}

/**
 * Resolve the canonical store total, falling back to the legacy payout_amount
 * for historical rows that predate the canonical columns.
 */
export function storeTotal(d: DeliveryFinancials): number {
  const v = d.store_total_amount ?? d.payout_amount ?? 0;
  return Number(v) || 0;
}

/** The platform fee for a delivery (constant 5 EGP, but read canonical if present). */
export function platformFee(d: DeliveryFinancials): number {
  if (d.platform_fee_amount != null) return Number(d.platform_fee_amount) || 0;
  return PLATFORM_FEE_EGP;
}

/**
 * Canonical rider earning = store total − platform fee, never negative.
 * Falls back to (payout_amount − 5) for legacy rows when canonical is null.
 */
export function riderEarning(d: DeliveryFinancials): number {
  if (d.rider_earning_amount != null) return Math.max(0, Number(d.rider_earning_amount) || 0);
  return Math.max(0, storeTotal(d) - platformFee(d));
}

/** True when a configured/quoted store total is valid (>= platform fee). */
export function isValidStoreTotal(total: number, fee: number = PLATFORM_FEE_EGP): boolean {
  return Number.isFinite(total) && total >= fee;
}

/**
 * Derive the full canonical breakdown from an Admin zone price.
 * Throws if the price is below the platform fee (which would make rider earning negative).
 */
export function deriveFinancials(zonePrice: number): {
  store_total_amount: number;
  platform_fee_amount: number;
  rider_earning_amount: number;
} {
  if (!isValidStoreTotal(zonePrice)) {
    throw new Error(`Invalid zone price ${zonePrice}: must be >= ${PLATFORM_FEE_EGP} EGP platform fee`);
  }
  return {
    store_total_amount: zonePrice,
    platform_fee_amount: PLATFORM_FEE_EGP,
    rider_earning_amount: zonePrice - PLATFORM_FEE_EGP,
  };
}
