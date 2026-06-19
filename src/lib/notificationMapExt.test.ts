import { describe, it, expect } from 'vitest';
import { templateForEvent, LIFECYCLE_TEMPLATES, dedupKey } from '../../supabase/functions/_shared/notification-map.ts';

describe('notification-map lifecycle templates', () => {
  it('maps driver_accepted to store', () => {
    const t = templateForEvent('driver_accepted');
    expect(t?.recipient).toBe('store');
  });

  it('maps arriving_pickup to store', () => {
    const t = templateForEvent('arriving_pickup');
    expect(t?.recipient).toBe('store');
  });

  it('maps arrived_destination to store', () => {
    const t = templateForEvent('arrived_destination');
    expect(t?.recipient).toBe('store');
  });

  it('maps delivered to store', () => {
    const t = templateForEvent('delivered');
    expect(t?.recipient).toBe('store');
  });

  it('maps cancelled to driver', () => {
    const t = templateForEvent('cancelled');
    expect(t?.recipient).toBe('driver');
  });

  it('maps earnings_under_review to driver', () => {
    const t = templateForEvent('earnings_under_review');
    expect(t?.recipient).toBe('driver');
  });

  it('maps earnings_resolved to driver', () => {
    const t = templateForEvent('earnings_resolved');
    expect(t?.recipient).toBe('driver');
  });

  it('maps earnings_appeal_submitted to driver', () => {
    const t = templateForEvent('earnings_appeal_submitted');
    expect(t?.recipient).toBe('driver');
    expect(t?.templateKey).toBe('appeal_submitted');
  });

  it('maps earnings_appeal_resolved to driver', () => {
    const t = templateForEvent('earnings_appeal_resolved');
    expect(t?.recipient).toBe('driver');
    expect(t?.templateKey).toBe('appeal_resolved');
  });

  it('returns null for unmapped events', () => {
    expect(templateForEvent('totally_unknown_event')).toBeNull();
    expect(templateForEvent('')).toBeNull();
  });

  it('all templates have en and ar content', () => {
    for (const [key, tmpl] of Object.entries(LIFECYCLE_TEMPLATES)) {
      expect(tmpl.en.title, `${key} missing en.title`).toBeTruthy();
      expect(tmpl.en.body, `${key} missing en.body`).toBeTruthy();
      expect(tmpl.ar.title, `${key} missing ar.title`).toBeTruthy();
      expect(tmpl.ar.body, `${key} missing ar.body`).toBeTruthy();
    }
  });

  it('all templates have a recipient and templateKey', () => {
    for (const [key, tmpl] of Object.entries(LIFECYCLE_TEMPLATES)) {
      expect(['store', 'driver']).toContain(tmpl.recipient);
      expect(tmpl.templateKey, `${key} missing templateKey`).toBeTruthy();
    }
  });
});

describe('dedupKey uniqueness', () => {
  it('produces distinct keys for different events', () => {
    const a = dedupKey('d1', 'delivered', 'u1', 'order_delivered', 'push');
    const b = dedupKey('d1', 'cancelled', 'u1', 'order_cancelled', 'push');
    expect(a).not.toBe(b);
  });

  it('produces distinct keys for different recipients', () => {
    const a = dedupKey('d1', 'delivered', 'u1', 'order_delivered', 'push');
    const b = dedupKey('d1', 'delivered', 'u2', 'order_delivered', 'push');
    expect(a).not.toBe(b);
  });

  it('produces the same key for the same inputs', () => {
    const a = dedupKey('d1', 'delivered', 'u1', 'order_delivered', 'push');
    const b = dedupKey('d1', 'delivered', 'u1', 'order_delivered', 'push');
    expect(a).toBe(b);
  });
});
