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
}

/** No-op: pricing is now computed server-side; no client cache to invalidate. */
export function invalidatePricingCache() {}

interface DeliveryQuote {
  ok: boolean;
  distance_km?: number;
  delivery_fee?: number;
  platform_fee?: number;
  total?: number;
  error?: string;
}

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
      return;
    }

    let isCancelled = false;

    const calculate = async () => {
      const requestId = ++requestIdRef.current;
      setLoading(true);
      setError(false);
      setOutOfZone(false);

      try {
        // Fetch server-authoritative price quote (uses haversine on the backend)
        const { data: quoteData, error: quoteError } = await supabase.rpc(
          'get_delivery_quote',
          {
            p_pickup_lat: pickup.lat,
            p_pickup_lng: pickup.lng,
            p_dest_lat: dropoff.lat,
            p_dest_lng: dropoff.lng,
          }
        );

        if (isCancelled || requestId !== requestIdRef.current) return;

        if (quoteError) {
          setDistanceKm(null); setFinalPrice(null);
          setError(true); setLoading(false); setRoutePath([]);
          return;
        }

        const quote = quoteData as DeliveryQuote;

        if (!quote.ok) {
          // Distance exceeds 15 km or other server rejection
          setDistanceKm(quote.distance_km ?? null);
          setFinalPrice(null);
          setOutOfZone(true);
          setError(false);
          setLoading(false);
          setRoutePath([]);
          return;
        }

        setDistanceKm(quote.distance_km ?? null);
        setFinalPrice(quote.total ?? null);

        // Fetch route path from Google Maps for visual display only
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
                const path = result.routes[0]?.overview_path?.map(
                  (p: google.maps.LatLng) => ({ lat: p.lat(), lng: p.lng() })
                ) || [];
                setRoutePath(path);
              }
            }
          );
        }

        setError(false);
        setLoading(false);
      } catch {
        if (!isCancelled) {
          setDistanceKm(null); setFinalPrice(null);
          setError(true); setLoading(false); setRoutePath([]);
        }
      }
    };

    const timer = setTimeout(calculate, 500);
    return () => { isCancelled = true; clearTimeout(timer); };
  }, [pickup?.lat, pickup?.lng, dropoff?.lat, dropoff?.lng]);

  return { loading, distanceKm, finalPrice, error, routePath, outOfZone };
}
