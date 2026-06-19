/**
 * Geofence / Rider-location pure logic — shared by the client and mirrored in SQL.
 *
 * IMPORTANT: This module provides client-side EARLY FEEDBACK and input validation only.
 * It does NOT authorize any delivery transition. The backend RPCs
 * (record_rider_location, rider_arrive_pickup, rider_arrive_destination,
 * complete_delivery_atomic) are the sole authority, using server-recorded GPS.
 * GPS can be spoofed on a rooted/jailbroken device — these controls reduce, not
 * eliminate, that risk; the server flags suspicious movement for Admin review.
 */

export const MAX_ACCEPTED_ACCURACY_M = 50;
export const PICKUP_RADIUS_M = 100;
export const DESTINATION_RADIUS_M = 200;
export const MAX_LOCATION_AGE_S = 60;
/** Above this ground speed between two fixes we treat movement as physically implausible. */
export const SUSPICIOUS_SPEED_KMH = 200;
/** Minimum seconds between accepted location writes (rate limit). */
export const MIN_LOCATION_INTERVAL_S = 1;

export interface LocationInput {
  lat: number;
  lng: number;
  accuracy?: number | null;
}

export interface LocationValidation {
  ok: boolean;
  error?:
    | 'invalid_latitude'
    | 'invalid_longitude'
    | 'accuracy_required'
    | 'accuracy_not_positive'
    | 'inaccurate_location';
}

/** Validate a raw GPS fix before recording it. Accuracy is required and bounded. */
export function validateLocationInput(loc: LocationInput): LocationValidation {
  if (!Number.isFinite(loc.lat) || loc.lat < -90 || loc.lat > 90) {
    return { ok: false, error: 'invalid_latitude' };
  }
  if (!Number.isFinite(loc.lng) || loc.lng < -180 || loc.lng > 180) {
    return { ok: false, error: 'invalid_longitude' };
  }
  if (loc.accuracy == null) return { ok: false, error: 'accuracy_required' };
  if (!(loc.accuracy > 0)) return { ok: false, error: 'accuracy_not_positive' };
  if (loc.accuracy > MAX_ACCEPTED_ACCURACY_M) return { ok: false, error: 'inaccurate_location' };
  return { ok: true };
}

/** Great-circle distance in metres between two coordinates. */
export function haversineMeters(
  lat1: number, lng1: number, lat2: number, lng2: number,
): number {
  const R = 6371000; // metres
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export interface MovementClassification {
  distanceM: number;
  seconds: number;
  speedKmh: number;
  suspicious: boolean;
}

/**
 * Classify movement between a previous fix and a new one.
 * Flags suspicious when the implied ground speed is physically implausible.
 * A zero/negative elapsed time with a non-trivial jump is also suspicious.
 */
export function classifyMovement(
  prev: { lat: number; lng: number; at: number } | null,
  next: { lat: number; lng: number; at: number },
): MovementClassification {
  if (!prev) return { distanceM: 0, seconds: 0, speedKmh: 0, suspicious: false };
  const distanceM = haversineMeters(prev.lat, prev.lng, next.lat, next.lng);
  const seconds = (next.at - prev.at) / 1000;
  if (seconds <= 0) {
    // Non-monotonic or duplicate timestamp; suspicious only if it also jumped.
    return { distanceM, seconds, speedKmh: Infinity, suspicious: distanceM > 50 };
  }
  const speedKmh = (distanceM / seconds) * 3.6;
  return { distanceM, seconds, speedKmh, suspicious: speedKmh > SUSPICIOUS_SPEED_KMH };
}

export type ArrivalReason =
  | 'no_location'
  | 'stale_location'
  | 'inaccurate_location'
  | 'suspicious_location'
  | 'outside_geofence'
  | 'missing_delivery_coordinates'
  | 'wrong_state'
  | 'not_assigned'
  | 'unauthorized'
  | 'not_found';

/** Map a backend arrival/geofence reason code to a bilingual user message. */
export function arrivalMessage(reason: string, lang: 'ar' | 'en'): string {
  const map: Record<ArrivalReason, { ar: string; en: string }> = {
    no_location:        { ar: 'لم يتم تسجيل موقعك — فعّل خدمة الموقع', en: 'No location recorded — enable location services' },
    stale_location:     { ar: 'بيانات موقعك قديمة — انتظر التحديث', en: 'Your location is stale — wait for an update' },
    inaccurate_location:{ ar: 'دقة GPS غير كافية — حاول مجدداً', en: 'GPS accuracy too low — try again' },
    suspicious_location:{ ar: 'تم رصد حركة غير منطقية في موقعك', en: 'Suspicious location movement detected' },
    outside_geofence:   { ar: 'أنت بعيد جداً عن الموقع المطلوب', en: 'You are too far from the required location' },
    missing_delivery_coordinates: { ar: 'إحداثيات الطلب غير متوفرة', en: 'Delivery coordinates are missing' },
    wrong_state:        { ar: 'حالة الطلب لا تسمح بهذا الإجراء', en: 'The delivery state does not allow this action' },
    not_assigned:       { ar: 'لم يتم تعيينك لهذا الطلب', en: 'You are not assigned to this delivery' },
    unauthorized:       { ar: 'غير مصرح', en: 'Unauthorized' },
    not_found:          { ar: 'الطلب غير موجود', en: 'Delivery not found' },
  };
  const entry = map[reason as ArrivalReason];
  if (!entry) return lang === 'ar' ? 'تعذّر تنفيذ الإجراء' : 'Could not complete the action';
  return lang === 'ar' ? entry.ar : entry.en;
}
