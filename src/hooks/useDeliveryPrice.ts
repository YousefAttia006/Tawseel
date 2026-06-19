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
        // Trusted server-side zone quote — zone found by pickup point,
        // distance computed via haversine, price from zone km_ranges.
        const { data: quoteData, error: quoteError } = await supabase.rpc(
          'get_delivery_quote',
          {
            p_pickup_lat: pickup.lat,
            p_pickup_lng: pickup.lng,
            p_dest_lat:   dropoff.lat,
            p_dest_lng:   dropoff.lng,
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

        // Fetch route path from Google Maps for visual display only.
        // This result is NOT used for pricing — server haversine is authoritative.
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
