import { describe, it, expect } from 'vitest';

// ── Grace period logic ──────────────────────────────────────────────────────

function pickupGraceDeadline(arrivedPickupAt: Date): Date {
  return new Date(arrivedPickupAt.getTime() + 5 * 60 * 1000);
}

function dropoffGraceDeadline(arrivedDropoffAt: Date): Date {
  return new Date(arrivedDropoffAt.getTime() + 7 * 60 * 1000);
}

function isPickupGraceExpired(arrivedPickupAt: Date, now: Date): boolean {
  return now >= pickupGraceDeadline(arrivedPickupAt);
}

function isDropoffGraceExpired(arrivedDropoffAt: Date, now: Date): boolean {
  return now >= dropoffGraceDeadline(arrivedDropoffAt);
}

// ── 2-minute Store response countdown ──────────────────────────────────────

function responseCountdownSeconds(arrivedPickupAt: Date, now: Date): number {
  const elapsed = Math.floor((now.getTime() - arrivedPickupAt.getTime()) / 1000);
  return Math.max(0, 120 - elapsed);
}

// ── Appeal state validation ────────────────────────────────────────────────

type ReviewStatus = 'pending' | 'approved_full' | 'approved_partial' | 'approved_none' | 'appealed';
type AppealStatus = 'none' | 'requested' | 'reviewed' | null;

function canSubmitAppeal(reviewStatus: ReviewStatus, appealStatus: AppealStatus): { allowed: boolean; reason?: string } {
  if (['approved_full', 'approved_partial', 'approved_none'].includes(reviewStatus)) {
    return { allowed: false, reason: 'already_resolved' };
  }
  if (appealStatus === 'reviewed') {
    return { allowed: false, reason: 'appeal_already_reviewed' };
  }
  return { allowed: true };
}

describe('pickup grace period (5 minutes)', () => {
  it('deadline is exactly 5 minutes after arrival', () => {
    const arrived = new Date('2026-06-20T10:00:00Z');
    const deadline = pickupGraceDeadline(arrived);
    expect(deadline.toISOString()).toBe('2026-06-20T10:05:00.000Z');
  });

  it('not expired at 4 min 59 sec', () => {
    const arrived = new Date('2026-06-20T10:00:00Z');
    const now = new Date('2026-06-20T10:04:59Z');
    expect(isPickupGraceExpired(arrived, now)).toBe(false);
  });

  it('expired at exactly 5 minutes', () => {
    const arrived = new Date('2026-06-20T10:00:00Z');
    const now = new Date('2026-06-20T10:05:00Z');
    expect(isPickupGraceExpired(arrived, now)).toBe(true);
  });

  it('expired at 6 minutes', () => {
    const arrived = new Date('2026-06-20T10:00:00Z');
    const now = new Date('2026-06-20T10:06:00Z');
    expect(isPickupGraceExpired(arrived, now)).toBe(true);
  });
});

describe('dropoff hidden grace period (7 minutes)', () => {
  it('deadline is exactly 7 minutes after arrival', () => {
    const arrived = new Date('2026-06-20T11:00:00Z');
    const deadline = dropoffGraceDeadline(arrived);
    expect(deadline.toISOString()).toBe('2026-06-20T11:07:00.000Z');
  });

  it('not expired at 6 min 59 sec', () => {
    const arrived = new Date('2026-06-20T11:00:00Z');
    const now = new Date('2026-06-20T11:06:59Z');
    expect(isDropoffGraceExpired(arrived, now)).toBe(false);
  });

  it('expired at exactly 7 minutes', () => {
    const arrived = new Date('2026-06-20T11:00:00Z');
    const now = new Date('2026-06-20T11:07:00Z');
    expect(isDropoffGraceExpired(arrived, now)).toBe(true);
  });
});

describe('Store 2-minute response countdown', () => {
  it('full 120 seconds at moment of arrival', () => {
    const arrived = new Date('2026-06-20T10:00:00Z');
    const now = new Date('2026-06-20T10:00:00Z');
    expect(responseCountdownSeconds(arrived, now)).toBe(120);
  });

  it('60 seconds remaining after 60s', () => {
    const arrived = new Date('2026-06-20T10:00:00Z');
    const now = new Date('2026-06-20T10:01:00Z');
    expect(responseCountdownSeconds(arrived, now)).toBe(60);
  });

  it('0 at exactly 2 minutes (auto-confirm fires)', () => {
    const arrived = new Date('2026-06-20T10:00:00Z');
    const now = new Date('2026-06-20T10:02:00Z');
    expect(responseCountdownSeconds(arrived, now)).toBe(0);
  });

  it('clamps to 0 past deadline', () => {
    const arrived = new Date('2026-06-20T10:00:00Z');
    const now = new Date('2026-06-20T10:05:00Z');
    expect(responseCountdownSeconds(arrived, now)).toBe(0);
  });
});

describe('in-app appeal eligibility', () => {
  it('allows appeal when pending', () => {
    expect(canSubmitAppeal('pending', null)).toEqual({ allowed: true });
  });

  it('allows re-submit when status is appealed but appeal not yet reviewed', () => {
    expect(canSubmitAppeal('appealed', 'requested')).toEqual({ allowed: true });
  });

  it('blocks appeal when approved_full', () => {
    expect(canSubmitAppeal('approved_full', null)).toMatchObject({ allowed: false, reason: 'already_resolved' });
  });

  it('blocks appeal when approved_partial', () => {
    expect(canSubmitAppeal('approved_partial', null)).toMatchObject({ allowed: false, reason: 'already_resolved' });
  });

  it('blocks appeal when approved_none', () => {
    expect(canSubmitAppeal('approved_none', null)).toMatchObject({ allowed: false, reason: 'already_resolved' });
  });

  it('blocks second appeal when already reviewed', () => {
    expect(canSubmitAppeal('pending', 'reviewed')).toMatchObject({ allowed: false, reason: 'appeal_already_reviewed' });
  });
});
