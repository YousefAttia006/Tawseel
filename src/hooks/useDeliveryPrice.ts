import { useEffect, useState, useRef } from 'react';
import { supabase } from '@/integrations/supabase/client';

interface Coords {
  lat: number;
  lng: number;
}

interface PriceResult {
  loading: boolean;
  distanceKm: number | null;
  finalPrice: number | null;
  error: boolean;
  routePath: { lat: number; lng: number }[];
  outOfZone: boolean;
  /** Zone name returned by server, or null when no zone matched */
  zoneName: string | null;
  /** 'unsupported_area' | 'pricing_not_configured' | null */
  errorCode: string | null;
}

interface ZoneQuoteResponse {
  ok: boolean;
  zone_id?: string;
  zone_name?: string;
  distance_km?: number;
  store_total_amount?: number;
  platform_fee_amount?: number;
  rider_earning_amount?: number;
  currency?: string;
  range_from_km?: number;
  range_to_km?: number;
  error?: string;
  error_ar?: string;
  error_code?: string;
  /** Google-encoded polyline of the real road route, from the server. */
  route_polyline?: string | null;
}

/**
 * Decode a Google "encoded polyline" string into lat/lng points.
 * Standalone (no google.maps.geometry dependency) so the route can be drawn
 * even before/without the Maps JS geometry library. Algorithm per Google's
 * Encoded Polyline Algorithm Format.
 */
function decodePolyline(encoded: string): { lat: number; lng: number }[] {
  const points: { lat: number; lng: number }[] = [];
  let index = 0, lat = 0, lng = 0;
  while (index < encoded.length) {
    let result = 0, shift = 0, b: number;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lat += (result & 1) ? ~(result >> 1) : (result >> 1);
    result = 0; shift = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lng += (result & 1) ? ~(result >> 1) : (result >> 1);
    points.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return points;
}

/** No-op: pricing is now zone-based and computed server-side. */
export function invalidatePricingCache() {}

export function useDeliveryPrice(
  pickup: Coords | null,
  dropoff: Coords | null
): PriceResult {
  const [loading, setLoading] = useState(false);
  const [distanceKm, setDistanceKm] = useState<number | null>(null);
  const [finalPrice, setFinalPrice] = useState<number | null>(null);
  const [error, setError] = useState(false);
  const [routePath, setRoutePath] = useState<{ lat: number; lng: number }[]>([]);
  const [outOfZone, setOutOfZone] = useState(false);
  const [zoneName, setZoneName] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const serviceRef = useRef<google.maps.DirectionsService | null>(null);
  const requestIdRef = useRef(0);

  useEffect(() => {
    if (!pickup || !dropoff) {
      setDistanceKm(null);
      setFinalPrice(null);
      setError(false);
      setLoading(false);
      setRoutePath([]);
      setOutOfZone(false);
      setZoneName(null);
      setErrorCode(null);
      return;
    }

    let isCancelled = false;

    const calculate = async () => {
      const requestId = ++requestIdRef.current;
      setLoading(true);
      setError(false);
      setOutOfZone(false);
      setZoneName(null);
      setErrorCode(null);

      try {
        // Trusted server-side zone quote. The delivery-quote Edge Function
        // computes the REAL road distance (Google Routes API) server-side, then
        // prices it from the zone km_ranges. Distance is never sent by the
        // client, so it cannot be faked to lower the price. Falls back to
        // haversine server-side if Google is unavailable.
        const { data: quoteData, error: quoteError } = await supabase.functions.invoke(
          'delivery-quote',
          {
            body: {
              action: 'preview',
              pickup_lat:  pickup.lat,
              pickup_lng:  pickup.lng,
              dropoff_lat: dropoff.lat,
              dropoff_lng: dropoff.lng,
            },
          }
        );

        if (isCancelled || requestId !== requestIdRef.current) return;

        if (quoteError) {
          setDistanceKm(null);
          setFinalPrice(null);
          setError(true);
          setLoading(false);
          setRoutePath([]);
          return;
        }

        const quote = quoteData as ZoneQuoteResponse;

        if (!quote.ok) {
          setDistanceKm(quote.distance_km ?? null);
          setFinalPrice(null);
          setOutOfZone(true);
          setErrorCode(quote.error_code ?? null);
          setZoneName(quote.zone_name ?? null);
          setError(false);
          setLoading(false);
          setRoutePath([]);
          return;
        }

        setDistanceKm(quote.distance_km ?? null);
        setFinalPrice(quote.store_total_amount ?? null);
        setZoneName(quote.zone_name ?? null);
        setErrorCode(null);
        setOutOfZone(false);
        setError(false);
        setLoading(false);

        // Preferred: draw the real road route from the server's Google Routes
        // polyline. This works regardless of client-side Maps key restrictions
        // (no dependency on the legacy Directions API being enabled).
        if (quote.route_polyline) {
          const path = decodePolyline(quote.route_polyline);
          if (path.length >= 2) {
            setRoutePath(path);
            return;
          }
        }

        // Fallback: client-side DirectionsService (used only when the server
        // didn't return a polyline). Visual only — pricing is server-authoritative.
        if (window.google?.maps?.DirectionsService) {
          if (!serviceRef.current) {
            serviceRef.current = new google.maps.DirectionsService();
          }
          serviceRef.current.route(
            {
              origin: { lat: pickup.lat, lng: pickup.lng },
              destination: { lat: dropoff.lat, lng: dropoff.lng },
              travelMode: google.maps.TravelMode.DRIVING,
              provideRouteAlternatives: false,
            },
            (result, status) => {
              if (isCancelled || requestId !== requestIdRef.current) return;
              if (status === google.maps.DirectionsStatus.OK && result) {
                const path =
                  result.routes[0]?.overview_path?.map((p: google.maps.LatLng) => ({
                    lat: p.lat(),
                    lng: p.lng(),
                  })) ?? [];
                setRoutePath(path);
              } else {
                // Route drawing failed — log why so we can see it in the device
                // console (REQUEST_DENIED = Directions API not enabled / key
                // restriction; ZERO_RESULTS = no drivable route).
                console.warn('[DirectionsService] route failed, status =', status);
              }
            }
          );
        }
      } catch {
        if (!isCancelled) {
          setDistanceKm(null);
          setFinalPrice(null);
          setError(true);
          setLoading(false);
          setRoutePath([]);
        }
      }
    };

    const timer = setTimeout(calculate, 500);
    return () => {
      isCancelled = true;
      clearTimeout(timer);
    };
  }, [pickup?.lat, pickup?.lng, dropoff?.lat, dropoff?.lng]);

  return {
    loading,
    distanceKm,
    finalPrice,
    error,
    routePath,
    outOfZone,
    zoneName,
    errorCode,
  };
}
