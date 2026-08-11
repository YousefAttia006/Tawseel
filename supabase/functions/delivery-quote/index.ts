/**
 * delivery-quote — server-authoritative quote priced by REAL road distance.
 *
 * Why this exists: pricing used straight-line (haversine) distance, which
 * understates the drive (e.g. 2.5 km straight line = 6 km drive). The real road
 * distance must be computed server-side so the client cannot fake it to lower
 * the price. This function:
 *   1. Verifies the caller's JWT and resolves their user id.
 *   2. Calls Google Routes API (DRIVE) to get the true road distance.
 *   3. Calls the service_role-only RPC (get/create_delivery_quote_road) which
 *      does zone resolution + km_ranges pricing using that distance.
 *
 * action: 'preview' → non-storing quote (live price as the store edits the map)
 * action: 'bind'    → stored 10-minute binding quote, returns quote_id (submit)
 *
 * If Google is unavailable the RPC is called with distance = null and falls
 * back to haversine, so a routing outage never blocks a quote.
 */
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const GOOGLE_KEY = Deno.env.get("GOOGLE_MAPS_API_KEY") ?? "";

const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

/**
 * Real driving distance (km) AND the route geometry (Google encoded polyline)
 * from a single Google Routes API call. Returns nulls on any failure so the
 * caller can fall back gracefully. The polyline is drawn on the map client-side
 * so the route follows real roads instead of a straight line — and because it
 * comes from this server call (same key that already prices the trip), it does
 * NOT depend on the client having the legacy Directions API enabled.
 */
async function roadRoute(
  pLat: number, pLng: number, dLat: number, dLng: number,
): Promise<{ km: number | null; polyline: string | null }> {
  if (!GOOGLE_KEY) return { km: null, polyline: null };
  try {
    const res = await fetch(
      "https://routes.googleapis.com/directions/v2:computeRoutes",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Goog-Api-Key": GOOGLE_KEY,
          "X-Goog-FieldMask": "routes.distanceMeters,routes.polyline.encodedPolyline",
        },
        body: JSON.stringify({
          origin:      { location: { latLng: { latitude: pLat, longitude: pLng } } },
          destination: { location: { latLng: { latitude: dLat, longitude: dLng } } },
          travelMode: "DRIVE",
          routingPreference: "TRAFFIC_UNAWARE",
        }),
      },
    );
    if (!res.ok) {
      console.error("[delivery-quote] Routes API HTTP", res.status, await res.text());
      return { km: null, polyline: null };
    }
    const data = await res.json() as {
      routes?: { distanceMeters?: number; polyline?: { encodedPolyline?: string } }[];
    };
    const route = data.routes?.[0];
    const meters = route?.distanceMeters;
    const km = (typeof meters === "number" && meters >= 0) ? meters / 1000 : null;
    const polyline = route?.polyline?.encodedPolyline ?? null;
    return { km, polyline };
  } catch (e) {
    console.error("[delivery-quote] Routes API error", (e as Error).message);
    return { km: null, polyline: null };
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  const authHeader = req.headers.get("Authorization") || "";
  const jwt = authHeader.replace("Bearer ", "");
  if (!jwt) return json({ ok: false, error_code: "not_authenticated" }, 401);

  // Resolve the caller from their JWT (anon client + their token).
  const authClient = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
  });
  const { data: { user }, error: userErr } = await authClient.auth.getUser(jwt);
  if (userErr || !user) return json({ ok: false, error_code: "not_authenticated" }, 401);

  try {
    const body = await req.json() as {
      action?: "preview" | "bind";
      pickup_lat?: number; pickup_lng?: number;
      dropoff_lat?: number; dropoff_lng?: number;
    };
    const action = body.action === "bind" ? "bind" : "preview";
    const pLat = Number(body.pickup_lat), pLng = Number(body.pickup_lng);
    const dLat = Number(body.dropoff_lat), dLng = Number(body.dropoff_lng);
    if (![pLat, pLng, dLat, dLng].every((n) => Number.isFinite(n))) {
      return json({ ok: false, error_code: "invalid_coordinates" }, 400);
    }

    const { km: distanceKm, polyline } = await roadRoute(pLat, pLng, dLat, dLng);

    const admin = createClient(SUPABASE_URL, SERVICE_KEY);
    const rpc = action === "bind" ? "create_delivery_quote_road" : "get_delivery_quote_road";
    const { data, error } = await admin.rpc(rpc, {
      p_store_user_id: user.id,
      p_pickup_lat: pLat, p_pickup_lng: pLng,
      p_dest_lat: dLat,   p_dest_lng: dLng,
      p_distance_km: distanceKm,
    });
    if (error) return json({ ok: false, error_code: "quote_failed", detail: error.message }, 500);

    // Attach the road geometry so the client can draw the real route. Spreading
    // works whether `data` is an object or null-ish; route_polyline is null when
    // Google didn't return geometry (client then falls back to straight line).
    return json({ ...(data as Record<string, unknown>), route_polyline: polyline });
  } catch (e) {
    return json({ ok: false, error_code: "quote_failed", detail: (e as Error).message }, 500);
  }
});
