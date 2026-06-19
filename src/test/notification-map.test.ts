import { describe, it, expect } from 'vitest';
import {
  templateForEvent,
  dedupKey,
  renderTemplate,
  LIFECYCLE_TEMPLATES,
} from '../../supabase/functions/_shared/notification-map';

describe('notification lifecycle mapping', () => {
  it('maps driver_accepted to a store-targeted driver_found template', () => {
    const t = templateForEvent('driver_accepted')!;
    expect(t.recipient).toBe('store');
    expect(t.templateKey).toBe('driver_found');
  });

  it('maps cancellation to the driver', () => {
    expect(templateForEvent('cancelled')!.recipient).toBe('driver');
  });

  it('maps earnings events to the driver', () => {
    expect(templateForEvent('earnings_under_review')!.recipient).toBe('driver');
    expect(templateForEvent('earnings_resolved')!.recipient).toBe('driver');
  });

  it('returns null for unknown / fake events', () => {
    expect(templateForEvent('fake_completion')).toBeNull();
    expect(templateForEvent('totally_made_up')).toBeNull();
  });

  it('renders both Arabic and English', () => {
    const t = templateForEvent('delivered')!;
    expect(renderTemplate(t, 'en').title).toMatch(/delivered/i);
    expect(renderTemplate(t, 'ar').title).toContain('تسليم');
  });

  it('dedup key is deterministic and unique per tuple', () => {
    const a = dedupKey('d1', 'delivered', 'u1', 'order_delivered', 'push');
    const b = dedupKey('d1', 'delivered', 'u1', 'order_delivered', 'push');
    const c = dedupKey('d1', 'delivered', 'u2', 'order_delivered', 'push');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('no template leaks OTP or phone wording', () => {
    for (const t of Object.values(LIFECYCLE_TEMPLATES)) {
      const text = JSON.stringify(t).toLowerCase();
      expect(text).not.toContain('otp');
      expect(text).not.toContain('phone');
    }
  });
});
