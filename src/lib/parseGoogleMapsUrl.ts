/**
 * Parse a pasted Google Maps URL into coordinates.
 *
 * Two outcomes:
 *  - { coords }              → coordinates were embedded in the URL and parsed
 *                              instantly on-device (no network needed).
 *  - { needsResolve, url }   → a short link (maps.app.goo.gl / goo.gl/maps)
 *                              whose coordinates are hidden behind a redirect;
 *                              the caller must resolve it server-side.
 *  - null                    → not a Google Maps URL we can use.
 *
 * Stores commonly share locations as Google Maps links (especially via
 * WhatsApp in the region), so accepting a pasted link is a big UX win over
 * forcing them to read raw lat/lng numbers.
 */

export interface ParsedMapsUrl {
  coords?: { lat: number; lng: number };
  needsResolve?: boolean;
  url?: string;
}

const LAT_RANGE = 90;
const LNG_RANGE = 180;

function validCoords(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= LAT_RANGE &&
    Math.abs(lng) <= LNG_RANGE &&
    // 0,0 is almost always a parse artefact, not a real shared pin.
    !(lat === 0 && lng === 0)
  );
}

/**
 * Extract coordinates from a *full* Google Maps URL string. Covers the common
 * shapes:
 *   ?q=LAT,LNG  /  ?query=LAT,LNG  /  ?ll=LAT,LNG  /  ?destination=LAT,LNG
 *   /@LAT,LNG,17z
 *   !3dLAT!4dLNG   (embedded place data)
 */
export function extractCoordsFromFullUrl(
  raw: string
): { lat: number; lng: number } | null {
  // 1) Query params that carry "lat,lng"
  const queryMatch = raw.match(
    /[?&](?:q|query|ll|destination|daddr|center)=(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/i
  );
  if (queryMatch) {
    const lat = parseFloat(queryMatch[1]);
    const lng = parseFloat(queryMatch[2]);
    if (validCoords(lat, lng)) return { lat, lng };
  }

  // 2) The "/@lat,lng,zoom" segment in place URLs
  const atMatch = raw.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (atMatch) {
    const lat = parseFloat(atMatch[1]);
    const lng = parseFloat(atMatch[2]);
    if (validCoords(lat, lng)) return { lat, lng };
  }

  // 3) Embedded place data "!3dLAT!4dLNG" (most precise — the actual pin)
  const dataMatch = raw.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
  if (dataMatch) {
    const lat = parseFloat(dataMatch[1]);
    const lng = parseFloat(dataMatch[2]);
    if (validCoords(lat, lng)) return { lat, lng };
  }

  return null;
}

/** Hosts whose links hide the coordinates behind a redirect. */
function isShortLink(host: string): boolean {
  return (
    host === 'maps.app.goo.gl' ||
    host === 'goo.gl' ||
    host === 'g.co' ||
    host.endsWith('.app.goo.gl')
  );
}

export function parseGoogleMapsUrl(input: string): ParsedMapsUrl | null {
  const trimmed = input.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;

  let host: string;
  try {
    host = new URL(trimmed).hostname.toLowerCase();
  } catch {
    return null;
  }

  // Short links: coordinates are not in the URL — resolve server-side.
  if (isShortLink(host)) {
    return { needsResolve: true, url: trimmed };
  }

  // Full Google Maps URLs: try to parse coordinates directly.
  const isMaps =
    host === 'maps.google.com' ||
    host === 'www.google.com' ||
    host === 'google.com' ||
    host.endsWith('.google.com') ||
    host.includes('google.');
  if (isMaps) {
    const coords = extractCoordsFromFullUrl(trimmed);
    if (coords) return { coords };
  }

  return null;
}
