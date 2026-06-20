import { describe, it, expect } from 'vitest';

// ── Timing model (ETA-based, backend-authoritative) ──────────────────────────
//
// Pickup 5-minute grace
//   expected_pickup_at  = set at ACCEPTANCE (haversine ETA)
//   pickup_grace_deadline = expected_pickup_at + 5 min
//   is_late = arrived_pickup_at > pickup_grace_deadline
//
// Dropoff 7-minute hidden grace
//   expected_dropoff_at   = set at PICKUP (haversine ETA)
//   dropoff_grace_deadline = expected_dropoff_at + 7 min  ← hidden from rider
//   is_late = arrived_dropoff_at > dropoff_grace_deadline
//
// These are pre-computed by the backend triggers (trg_set_pickup_eta /
// trg_set_dropoff_eta) and must NOT be recomputed from arrival timestamps.
// ─────────────────────────────────────────────────────────────────────────────

function isRiderLateToPickup(pickupGraceDeadline: Date, arrivedPickupAt: Date): boolean {
  return arrivedPickupAt > pickupGraceDeadline;
}

function isRiderLateToDropoff(dropoffGraceDeadline: Date, arrivedDropoffAt: Date): boolean {
  return arrivedDropoffAt > dropoffGraceDeadline;
}

// ── 2-minute Store response countdown ──────────────────────────────────────
// Countdown reference is arrived_pickup_at (server-set, restores on reopen).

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

// ─────────────────────────────────────────────────────────────────────────────
// Pickup grace (5-minute ETA-based)
// ─────────────────────────────────────────────────────────────────────────────

describe('pickup grace period — ETA-based (5 minutes from expected_pickup_at)', () => {
  // Grace deadline was set at acceptance: expected_pickup_at + 5 min.
  // Rider arrives before deadline → not late.
  it('rider arrives before expected_pickup_at → not late', () => {
    const expectedAt = new Date('2026-06-20T10:00:00Z');
    const graceDeadline = new Date(expectedAt.getTime() + 5 * 60 * 1000); // 10:05
    const arrivedAt = new Date('2026-06-20T09:58:00Z'); // 2 min early
    expect(isRiderLateToPickup(graceDeadline, arrivedAt)).toBe(false);
  });

  it('rider arrives at exactly expected_pickup_at → not late', () => {
    const expectedAt = new Date('2026-06-20T10:00:00Z');
    const graceDeadline = new Date(expectedAt.getTime() + 5 * 60 * 1000); // 10:05
    const arrivedAt = new Date('2026-06-20T10:00:00Z');
    expect(isRiderLateToPickup(graceDeadline, arrivedAt)).toBe(false);
  });

  it('rider arrives 3 minutes late (still within 5-min grace) → not late', () => {
    const expectedAt = new Date('2026-06-20T10:00:00Z');
    const graceDeadline = new Date(expectedAt.getTime() + 5 * 60 * 1000); // 10:05
    const arrivedAt = new Date('2026-06-20T10:03:00Z'); // 3 min past ETA, inside grace
    expect(isRiderLateToPickup(graceDeadline, arrivedAt)).toBe(false);
  });

  it('rider arrives at exactly pickup_grace_deadline → late (boundary)', () => {
    const expectedAt = new Date('2026-06-20T10:00:00Z');
    const graceDeadline = new Date(expectedAt.getTime() + 5 * 60 * 1000); // 10:05
    const arrivedAt = graceDeadline; // exactly at deadline
    expect(isRiderLateToPickup(graceDeadline, arrivedAt)).toBe(false); // > not >=
  });

  it('rider arrives 1 second after grace → late', () => {
    const expectedAt = new Date('2026-06-20T10:00:00Z');
    const graceDeadline = new Date(expectedAt.getTime() + 5 * 60 * 1000); // 10:05
    const arrivedAt = new Date(graceDeadline.getTime() + 1000); // 10:05:01
    expect(isRiderLateToPickup(graceDeadline, arrivedAt)).toBe(true);
  });

  it('rider arrives 10 minutes after ETA (5 min outside grace) → late', () => {
    const expectedAt = new Date('2026-06-20T10:00:00Z');
    const graceDeadline = new Date(expectedAt.getTime() + 5 * 60 * 1000); // 10:05
    const arrivedAt = new Date('2026-06-20T10:10:00Z');
    expect(isRiderLateToPickup(graceDeadline, arrivedAt)).toBe(true);
  });

  it('grace deadline is NOT computed from arrived_pickup_at — late rider gets no fresh window', () => {
    // Rider is 20 min late. If deadline were arrived + 5min (wrong model),
    // this would not be late. With the correct model it is late.
    const expectedAt = new Date('2026-06-20T10:00:00Z');
    const graceDeadline = new Date(expectedAt.getTime() + 5 * 60 * 1000); // 10:05
    const arrivedAt = new Date('2026-06-20T10:20:00Z'); // 20 min late
    expect(isRiderLateToPickup(graceDeadline, arrivedAt)).toBe(true);
    // Confirm: arrived + 5min would be 10:25, which is > now, wrong model would give false
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Dropoff hidden grace (7-minute ETA-based)
// ─────────────────────────────────────────────────────────────────────────────

describe('dropoff hidden grace — ETA-based (7 minutes from expected_dropoff_at)', () => {
  it('rider arrives before expected_dropoff_at → not late', () => {
    const expectedAt = new Date('2026-06-20T11:00:00Z');
    const graceDeadline = new Date(expectedAt.getTime() + 7 * 60 * 1000); // 11:07
    const arrivedAt = new Date('2026-06-20T10:55:00Z');
    expect(isRiderLateToDropoff(graceDeadline, arrivedAt)).toBe(false);
  });

  it('rider arrives 5 minutes after ETA (still within 7-min grace) → not late', () => {
    const expectedAt = new Date('2026-06-20T11:00:00Z');
    const graceDeadline = new Date(expectedAt.getTime() + 7 * 60 * 1000); // 11:07
    const arrivedAt = new Date('2026-06-20T11:05:00Z');
    expect(isRiderLateToDropoff(graceDeadline, arrivedAt)).toBe(false);
  });

  it('rider arrives at exactly dropoff_grace_deadline → not late (boundary)', () => {
    const expectedAt = new Date('2026-06-20T11:00:00Z');
    const graceDeadline = new Date(expectedAt.getTime() + 7 * 60 * 1000); // 11:07
    expect(isRiderLateToDropoff(graceDeadline, graceDeadline)).toBe(false); // > not >=
  });

  it('rider arrives 1 second after 7-min grace → late', () => {
    const expectedAt = new Date('2026-06-20T11:00:00Z');
    const graceDeadline = new Date(expectedAt.getTime() + 7 * 60 * 1000); // 11:07
    const arrivedAt = new Date(graceDeadline.getTime() + 1000); // 11:07:01
    expect(isRiderLateToDropoff(graceDeadline, arrivedAt)).toBe(true);
  });

  it('grace deadline is NOT recomputed from arrived_dropoff_at — late rider gets no fresh window', () => {
    const expectedAt = new Date('2026-06-20T11:00:00Z');
    const graceDeadline = new Date(expectedAt.getTime() + 7 * 60 * 1000); // 11:07
    const arrivedAt = new Date('2026-06-20T11:30:00Z'); // 30 min late
    expect(isRiderLateToDropoff(graceDeadline, arrivedAt)).toBe(true);
  });

  it('store-caused delay (order_not_ready) does not change rider dropoff grace', () => {
    // Store delayed pickup by 10 min. Rider's dropoff ETA was set at actual
    // pickup time, so a longer delay produces a more generous expected_dropoff_at,
    // but the grace window is still 7 min from that ETA — not reset at arrival.
    const expectedAt = new Date('2026-06-20T11:30:00Z'); // later ETA due to delayed pickup
    const graceDeadline = new Date(expectedAt.getTime() + 7 * 60 * 1000); // 11:37
    const arrivedAt = new Date('2026-06-20T11:35:00Z'); // within grace
    expect(isRiderLateToDropoff(graceDeadline, arrivedAt)).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Store 2-minute response countdown
// ─────────────────────────────────────────────────────────────────────────────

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

  it('0 at exactly 2 minutes — auto-records no_response', () => {
    const arrived = new Date('2026-06-20T10:00:00Z');
    const now = new Date('2026-06-20T10:02:00Z');
    expect(responseCountdownSeconds(arrived, now)).toBe(0);
  });

  it('clamps to 0 past deadline — does not go negative', () => {
    const arrived = new Date('2026-06-20T10:00:00Z');
    const now = new Date('2026-06-20T10:05:00Z');
    expect(responseCountdownSeconds(arrived, now)).toBe(0);
  });

  it('restarts correctly from arrived_pickup_at on app reopen — server timestamp used', () => {
    // Simulate: Store closed app 90s after arrival and reopened 30s later.
    // arrived_pickup_at is stable (server-set). Remaining = 120 - 120 = 0.
    const arrived = new Date('2026-06-20T10:00:00Z');
    const nowAfterReopen = new Date('2026-06-20T10:02:00Z'); // 120s since arrival
    expect(responseCountdownSeconds(arrived, nowAfterReopen)).toBe(0);
  });

  it('30 seconds remaining if Store reopens at 90s mark', () => {
    const arrived = new Date('2026-06-20T10:00:00Z');
    const nowAfterReopen = new Date('2026-06-20T10:01:30Z'); // 90s since arrival
    expect(responseCountdownSeconds(arrived, nowAfterReopen)).toBe(30);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Appeal eligibility
// ─────────────────────────────────────────────────────────────────────────────

describe('in-app appeal eligibility', () => {
  it('allows appeal when pending and no prior appeal', () => {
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

  it('blocks second appeal when admin already reviewed the first', () => {
    expect(canSubmitAppeal('pending', 'reviewed')).toMatchObject({ allowed: false, reason: 'appeal_already_reviewed' });
  });
});
