import { describe, it, expect } from 'vitest';
import { planCheckout, CheckoutError } from '../../supabase/functions/_shared/checkout-logic';

describe('planCheckout — trusted branch selection', () => {
  it('no credit when useCredit=false', () => {
    expect(planCheckout({ storeTotal: 80, availableCredit: 50, useCredit: false }))
      .toEqual({ branch: 'no_credit', storeTotal: 80, creditApplied: 0, cardAmount: 80, method: 'card' });
  });

  it('no credit when none available even if useCredit=true', () => {
    expect(planCheckout({ storeTotal: 80, availableCredit: 0, useCredit: true }).branch).toBe('no_credit');
  });

  it('full credit when credit covers the whole total', () => {
    const p = planCheckout({ storeTotal: 80, availableCredit: 100, useCredit: true });
    expect(p.branch).toBe('full_credit');
    expect(p.creditApplied).toBe(80);
    expect(p.cardAmount).toBe(0);
    expect(p.method).toBe('store_credit');
  });

  it('full credit when credit exactly equals total', () => {
    const p = planCheckout({ storeTotal: 80, availableCredit: 80, useCredit: true });
    expect(p.branch).toBe('full_credit');
    expect(p.cardAmount).toBe(0);
  });

  it('partial credit splits between credit and card', () => {
    const p = planCheckout({ storeTotal: 80, availableCredit: 30, useCredit: true });
    expect(p.branch).toBe('partial_credit');
    expect(p.creditApplied).toBe(30);
    expect(p.cardAmount).toBe(50);
    expect(p.method).toBe('credit_plus_card');
  });

  it('never lets the client exceed available credit', () => {
    // availableCredit is the server value; useCredit cannot pull more than that
    const p = planCheckout({ storeTotal: 80, availableCredit: 30, useCredit: true });
    expect(p.creditApplied).toBeLessThanOrEqual(30);
  });

  it('rejects a store total below the platform fee', () => {
    expect(() => planCheckout({ storeTotal: 4, availableCredit: 0, useCredit: false })).toThrow(CheckoutError);
  });

  it('handles float amounts without drift', () => {
    const p = planCheckout({ storeTotal: 80.1, availableCredit: 30.05, useCredit: true });
    expect(p.creditApplied + p.cardAmount).toBeCloseTo(80.1, 2);
  });
});
