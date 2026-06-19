import { describe, it, expect } from 'vitest';
import { mapPaymobRefundOutcome } from '../../supabase/functions/_shared/refund-outcome';

describe('mapPaymobRefundOutcome', () => {
  it('ok + success → refunded', () => {
    expect(mapPaymobRefundOutcome(true, 200, { success: true })).toBe('refunded');
  });
  it('ok with no explicit success flag → refunded', () => {
    expect(mapPaymobRefundOutcome(true, 200, {})).toBe('refunded');
  });
  it('404 → failed (retryable)', () => {
    expect(mapPaymobRefundOutcome(false, 404, { detail: 'Transaction not found' })).toBe('failed');
  });
  it('"not found" message → failed', () => {
    expect(mapPaymobRefundOutcome(false, 400, { message: 'transaction Not Found' })).toBe('failed');
  });
  it('other error → requires_review', () => {
    expect(mapPaymobRefundOutcome(false, 500, { detail: 'gateway error' })).toBe('requires_review');
  });
  it('ok=true but success=false → not refunded', () => {
    expect(mapPaymobRefundOutcome(true, 200, { success: false })).toBe('requires_review');
  });
});
