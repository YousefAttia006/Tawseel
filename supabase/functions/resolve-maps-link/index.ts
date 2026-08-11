/**
 * resolve-maps-link — turn a Google Maps SHORT link into coordinates.
 *
 * Short links (maps.app.goo.gl / goo.gl/maps) hide the coordinates behind an
 * HTTP redirect. The browser/WebView can't follow that redirect and read the
 * destination (CORS + opaque redirects), so we do it server-side here:
 *   1. Follow the redirect chain to the full Google Maps URL.
 *   2. Parse coordinates out of that URL (@lat,lng / !3d!4d / ?q=lat,lng).
 *
 * Full links with embedded coordinates are parsed on-device and never reach
 * this function. JWT-verified so only signed-in users can call it.
 */
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;

const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

const ALLOWED_HOSTS = new Set([
  "maps.app.goo.gl",
  "goo.gl",
  "g.co",
]);

function validCoords(lat: number, lng: number): boolean {
  return (
    Number.isFinite(lat) && Number.isFinite(lng) &&
    Math.abs(lat) <= 90 && Math.abs(lng) <= 180 &&
    !(lat === 0 && lng === 0)
  );
}

function extractCoords(url: string): { lat: number; lng: number } | null {
  const q = url.match(/[?&](?:q|query|ll|destination|daddr|center)=(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/i);
  if (q) { const lat = parseFloat(q[1]), lng = parseFloat(q[2]); if (validCoords(lat, lng)) return { lat, lng }; }
  const d = url.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/);
  if (d) { const lat = parseFloat(d[1]), lng = parseFloat(d[2]); if (validCoords(lat, lng)) return { lat, lng }; }
  const at = url.match(/@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)/);
  if (at) { const lat = parseFloat(at[1]), lng = parseFloat(at[2]); if (validCoords(lat, lng)) return { lat, lng }; }
  return null;
}

/** Follow redirects manually so we can read each Location header. */
async function resolveFinalUrl(start: string, maxHops = 5): Promise<string> {
  let current = start;
  for (let i = 0; i < maxHops; i++) {
    const res = await fetch(current, {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; TawseelBot/1.0)" },
    });
    const loc = res.headers.get("location");
    // Drain the body so the connection can be reused/closed cleanly.
    await res.body?.cancel();
    if (loc && res.status >= 300 && res.status < 400) {
      current = new URL(loc, current).toString();
      // Found coordinates in an intermediate redirect — stop early.
      if (extractCoords(current)) return current;
      continue;
    }
    return current;
  }
  return current;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  const authHeader = req.headers.get("Authorization") || "";
  const jwt = authHeader.replace("Bearer ", "");
  if (!jwt) return json({ ok: false, error_code: "not_authenticated" }, 401);

  const authClient = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
  });
  const { data: { user }, error: userErr } = await authClient.auth.getUser(jwt);
  if (userErr || !user) return json({ ok: false, error_code: "not_authenticated" }, 401);

  try {
    const body = await req.json() as { url?: string };
    const raw = (body.url ?? "").trim();
    if (!/^https?:\/\//i.test(raw)) return json({ ok: false, error_code: "invalid_url" }, 400);

    let host: string;
    try { host = new URL(raw).hostname.toLowerCase(); }
    catch { return json({ ok: false, error_code: "invalid_url" }, 400); }

    // SSRF guard: only resolve known Google short-link hosts.
    if (!ALLOWED_HOSTS.has(host) && !host.endsWith(".app.goo.gl")) {
      return json({ ok: false, error_code: "unsupported_host" }, 400);
    }

    const finalUrl = await resolveFinalUrl(raw);
    const coords = extractCoords(finalUrl);
    if (!coords) return json({ ok: false, error_code: "no_coordinates" });

    return json({ ok: true, lat: coords.lat, lng: coords.lng });
  } catch (e) {
    return json({ ok: false, error_code: "resolve_failed", detail: (e as Error).message }, 500);
  }
});
