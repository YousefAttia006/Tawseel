import { describe, it, expect } from 'vitest';
import {
  validateLocationInput,
  haversineMeters,
  classifyMovement,
  arrivalMessage,
  MAX_ACCEPTED_ACCURACY_M,
  SUSPICIOUS_SPEED_KMH,
} from './geofence';

describe('validateLocationInput', () => {
  it('accepts a good fix', () => {
    expect(validateLocationInput({ lat: 30.0, lng: 31.2, accuracy: 10 })).toEqual({ ok: true });
  });
  it('rejects out-of-range latitude', () => {
    expect(validateLocationInput({ lat: 95, lng: 31, accuracy: 10 }).error).toBe('invalid_latitude');
  });
  it('rejects out-of-range longitude', () => {
    expect(validateLocationInput({ lat: 30, lng: 200, accuracy: 10 }).error).toBe('invalid_longitude');
  });
  it('requires accuracy', () => {
    expect(validateLocationInput({ lat: 30, lng: 31, accuracy: null }).error).toBe('accuracy_required');
  });
  it('rejects non-positive accuracy', () => {
    expect(validateLocationInput({ lat: 30, lng: 31, accuracy: 0 }).error).toBe('accuracy_not_positive');
  });
  it('rejects accuracy above the max', () => {
    expect(validateLocationInput({ lat: 30, lng: 31, accuracy: MAX_ACCEPTED_ACCURACY_M + 1 }).error)
      .toBe('inaccurate_location');
  });
});

describe('haversineMeters', () => {
  it('is ~0 for identical points', () => {
    expect(haversineMeters(30, 31, 30, 31)).toBeCloseTo(0, 5);
  });
  it('approximates a known short distance', () => {
    // ~111 m per 0.001 deg latitude near the equator-ish
    const d = haversineMeters(30.0, 31.0, 30.001, 31.0);
    expect(d).toBeGreaterThan(100);
    expect(d).toBeLessThan(120);
  });
});

describe('classifyMovement', () => {
  it('no previous fix is not suspicious', () => {
    expect(classifyMovement(null, { lat: 30, lng: 31, at: 1000 }).suspicious).toBe(false);
  });
  it('normal walking/driving speed is not suspicious', () => {
    const prev = { lat: 30.0, lng: 31.0, at: 0 };
    const next = { lat: 30.001, lng: 31.0, at: 10_000 }; // ~111m in 10s = ~40 km/h
    const m = classifyMovement(prev, next);
    expect(m.suspicious).toBe(false);
    expect(m.speedKmh).toBeGreaterThan(0);
  });
  it('teleport jump is suspicious', () => {
    const prev = { lat: 30.0, lng: 31.0, at: 0 };
    const next = { lat: 31.0, lng: 32.0, at: 1_000 }; // ~140km in 1s
    const m = classifyMovement(prev, next);
    expect(m.suspicious).toBe(true);
    expect(m.speedKmh).toBeGreaterThan(SUSPICIOUS_SPEED_KMH);
  });
  it('duplicate timestamp with a jump is suspicious', () => {
    const prev = { lat: 30.0, lng: 31.0, at: 5_000 };
    const next = { lat: 30.01, lng: 31.0, at: 5_000 };
    expect(classifyMovement(prev, next).suspicious).toBe(true);
  });
  it('duplicate timestamp without movement is not suspicious', () => {
    const prev = { lat: 30.0, lng: 31.0, at: 5_000 };
    const next = { lat: 30.0, lng: 31.0, at: 5_000 };
    expect(classifyMovement(prev, next).suspicious).toBe(false);
  });
});

describe('arrivalMessage', () => {
  it('maps known reasons in both languages', () => {
    expect(arrivalMessage('outside_geofence', 'en')).toMatch(/too far/i);
    expect(arrivalMessage('outside_geofence', 'ar')).toContain('بعيد');
    expect(arrivalMessage('suspicious_location', 'en')).toMatch(/suspicious/i);
  });
  it('falls back for unknown reasons', () => {
    expect(arrivalMessage('weird_code', 'en')).toMatch(/could not/i);
    expect(arrivalMessage('weird_code', 'ar')).toContain('تعذّر');
  });
});
