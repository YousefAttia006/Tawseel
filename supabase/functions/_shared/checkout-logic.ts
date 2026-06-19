/**
 * Shared, pure checkout branch-selection logic.
 * Imported by the checkout-delivery Edge Function (Deno) AND unit-tested via vitest.
 * No Supabase/Deno imports here so it stays portable and testable.
 *
 * The Store may only choose WHETHER to apply available credit. All amounts are
 * derived server-side from the trusted quote total and the server-known balance.
 * The client never supplies store total, credit amount, card remainder, fee, or earning.
 */

export const PLATFORM_FEE_EGP = 5;

export type CheckoutBranch = 'no_credit' | 'full_credit' | 'partial_credit';

export interface CheckoutPlan {
  branch: CheckoutBranch;
  storeTotal: number;
  creditApplied: number;
  cardAmount: number;
  /** payment method recorded on success */
  method: 'card' | 'store_credit' | 'credit_plus_card';
}

export interface CheckoutInput {
  /** trusted store total from the quote (EGP) */
  storeTotal: number;
  /** server-known available store credit (EGP) */
  availableCredit: number;
  /** the only client choice: apply available credit or not */
  useCredit: boolean;
}

export class CheckoutError extends Error {}

/**
 * Derive the trusted checkout plan. Throws on invalid store total.
 * Rounds money to 2 decimals to avoid float drift.
 */
export function planCheckout(input: CheckoutInput): CheckoutPlan {
  const storeTotal = round2(input.storeTotal);
  if (!Number.isFinite(storeTotal) || storeTotal < PLATFORM_FEE_EGP) {
    throw new CheckoutError(`invalid_store_total`);
  }
  const available = Math.max(0, round2(input.availableCredit) || 0);

  if (!input.useCredit || available <= 0) {
    return { branch: 'no_credit', storeTotal, creditApplied: 0, cardAmount: storeTotal, method: 'card' };
  }

  const creditApplied = round2(Math.min(available, storeTotal));
  const cardAmount = round2(storeTotal - creditApplied);

  if (cardAmount <= 0) {
    return { branch: 'full_credit', storeTotal, creditApplied: storeTotal, cardAmount: 0, method: 'store_credit' };
  }
  return { branch: 'partial_credit', storeTotal, creditApplied, cardAmount, method: 'credit_plus_card' };
}

function round2(n: number): number {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}
