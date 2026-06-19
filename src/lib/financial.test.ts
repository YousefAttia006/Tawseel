import { describe, it, expect } from 'vitest';
import {
  PLATFORM_FEE_EGP,
  storeTotal,
  platformFee,
  riderEarning,
  isValidStoreTotal,
  deriveFinancials,
} from './financial';

describe('canonical financial model', () => {
  it('store total reads canonical field', () => {
    expect(storeTotal({ store_total_amount: 80 })).toBe(80);
  });

  it('store total falls back to legacy payout_amount', () => {
    expect(storeTotal({ payout_amount: 60 })).toBe(60);
  });

  it('platform fee defaults to 5 EGP', () => {
    expect(platformFee({})).toBe(PLATFORM_FEE_EGP);
    expect(platformFee({ platform_fee_amount: 5 })).toBe(5);
  });

  it('rider earning = store total - platform fee (canonical)', () => {
    expect(riderEarning({ store_total_amount: 80 })).toBe(75);
  });

  it('rider earning uses canonical rider_earning_amount when present', () => {
    expect(riderEarning({ store_total_amount: 80, rider_earning_amount: 75 })).toBe(75);
  });

  it('rider earning falls back to payout_amount - 5 for legacy rows', () => {
    expect(riderEarning({ payout_amount: 60 })).toBe(55);
  });

  it('rider earning is never negative', () => {
    expect(riderEarning({ store_total_amount: 3 })).toBe(0);
    expect(riderEarning({ payout_amount: 2 })).toBe(0);
  });

  it('never treats store total as rider earning', () => {
    const d = { store_total_amount: 100 };
    expect(riderEarning(d)).not.toBe(storeTotal(d));
    expect(riderEarning(d)).toBe(95);
  });

  it('rejects store total below platform fee', () => {
    expect(isValidStoreTotal(4)).toBe(false);
    expect(isValidStoreTotal(5)).toBe(true);
    expect(isValidStoreTotal(80)).toBe(true);
  });

  it('deriveFinancials produces the full canonical breakdown', () => {
    expect(deriveFinancials(80)).toEqual({
      store_total_amount: 80,
      platform_fee_amount: 5,
      rider_earning_amount: 75,
    });
  });

  it('deriveFinancials throws when price is below the platform fee', () => {
    expect(() => deriveFinancials(3)).toThrow();
  });

  it('handles null/undefined safely', () => {
    expect(storeTotal({})).toBe(0);
    expect(riderEarning({})).toBe(0);
  });
});
