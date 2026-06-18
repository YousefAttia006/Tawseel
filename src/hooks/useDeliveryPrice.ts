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

interface PricingRow {
  km_from: number;
  km_to: number;
  price: number;
}

/** Fetch pricing tiers from Supabase (cached for the session) */
let _pricingCache: PricingRow[] | null = null;
async function fetchPricing(): Promise<PricingRow[]> {
  if (_pricingCache) return _pricingCache;
  const { data } = await supabase
    .from('delivery_pricing')
    .select('km_from, km_to, price')
    .order('km_from', { ascending: true });
  _pricingCache = (data as PricingRow[]) ?? [];
  return _pricingCache;
}

/** Invalidate the pricing cache (call after admin updates pricing) */
export function invalidatePricingCache() {
  _pricingCache = null;
}

/** Look up price for a given distance in km. Returns null if no range matches. */
function lookupPrice(distanceKm: number, tiers: PricingRow[]): number | null {
  for (const tier of tiers) {
    if (distanceKm >= tier.km_from && distanceKm < tier.km_to) {
      return tier.price;
    }
  }
  // Also match the last tier's upper bound exactly
  if (tiers.length > 0) {
    const last = tiers[tiers.length - 1];
    if (distanceKm === last.km_to) return last.price;
  }
  return null;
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
  const serviceRef = useRef<google.maps.DirectionsService | null>(null);
  const requestIdRef = useRef(0);

  useEffect(() => {
    if (!pickup || !dropoff) {
      setDistanceKm(null);
      setFinalPrice(null);
      setError(false);
      setLoading(false);
      setRoutePath([]);
      return;
    }

    let isCancelled = false;

    const calculate = async () => {
      const requestId = ++requestIdRef.current;
      setLoading(true);
      setError(false);

      try {
        if (!window.google?.maps?.DirectionsService) {
          if (!isCancelled) { setError(true); setLoading(false); }
          return;
        }

        if (!serviceRef.current) {
          serviceRef.current = new google.maps.DirectionsService();
        }

        const request: google.maps.DirectionsRequest = {
          origin: { lat: pickup.lat, lng: pickup.lng },
          destination: { lat: dropoff.lat, lng: dropoff.lng },
          travelMode: google.maps.TravelMode.DRIVING,
          unitSystem: google.maps.UnitSystem.METRIC,
          provideRouteAlternatives: false,
        };

        serviceRef.current.route(request, async (result, status) => {
          if (isCancelled || requestId !== requestIdRef.current) return;

          if (status !== google.maps.DirectionsStatus.OK || !result) {
            setDistanceKm(null); setFinalPrice(null);
            setError(true); setLoading(false); setRoutePath([]);
            return;
          }

          const leg = result.routes?.[0]?.legs?.[0];
          const meters = leg?.distance?.value;

          if (typeof meters !== 'number') {
            setDistanceKm(null); setFinalPrice(null);
            setError(true); setLoading(false); setRoutePath([]);
            return;
          }

          const km = meters / 1000;
          const path = result.routes[0]?.overview_path?.map((p: google.maps.LatLng) => ({
            lat: p.lat(), lng: p.lng(),
          })) || [];

          // Fetch pricing tiers and find price
          const tiers = await fetchPricing();
          const price = lookupPrice(km, tiers);

          setDistanceKm(km);
          setFinalPrice(price);
          setRoutePath(path);
          setError(false);
          setLoading(false);
        });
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

  const outOfZone = distanceKm !== null && finalPrice === null;

  return { loading, distanceKm, finalPrice, error, routePath, outOfZone };
}
