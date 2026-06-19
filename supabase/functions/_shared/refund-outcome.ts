/**
 * Pure mapping of a Paymob refund HTTP response to a truthful internal status.
 * Shared by admin-cancel-refund / refund-delivery and unit-tested via vitest.
 *
 *   refunded         — provider confirmed the refund
 *   failed           — provider says no such charge (404 / "not found"); safe to retry
 *   requires_review  — ambiguous/other error; do NOT blindly retry (double-refund risk)
 */
export type RefundStatus = 'refunded' | 'failed' | 'requires_review';

export function mapPaymobRefundOutcome(
  httpOk: boolean,
  httpStatus: number,
  body: Record<string, unknown> | null,
): RefundStatus {
  const success = body?.success;
  if (httpOk && success !== false) return 'refunded';

  const detail = String((body?.detail ?? body?.message ?? '')).toLowerCase();
  const isNotFound = httpStatus === 404 || detail.includes('not found');
  return isNotFound ? 'failed' : 'requires_review';
}
