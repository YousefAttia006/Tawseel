/**
 * send-push — deliver push notifications via APNs (iOS) directly.
 * Reads device tokens from the `device_tokens` table.
 *
 * Required Supabase secrets:
 *   APNS_AUTH_KEY   — full content of the .p8 file (including BEGIN/END lines)
 *   APNS_KEY_ID     — 10-character Key ID from Apple Developer
 *   APNS_TEAM_ID    — Apple Team ID (defaults to DFW9WG233P)
 *   APNS_BUNDLE_ID  — app bundle ID (defaults to com.tawseel.delivery)
 */

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;

interface Payload {
  user_id?: string;
  user_ids?: string[];
  target?: 'all_drivers' | 'all_stores' | 'all_users';
  title: string;
  body: string;
  data?: Record<string, unknown>;
  campaign_id?: string;
}

// ─── APNs JWT ────────────────────────────────────────────────────────────────

let _cachedJWT: { token: string; exp: number } | null = null;

async function getAPNsJWT(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (_cachedJWT && now < _cachedJWT.exp - 60) return _cachedJWT.token;

  const authKey = Deno.env.get('APNS_AUTH_KEY')!;
  const keyId   = Deno.env.get('APNS_KEY_ID')!;
  const teamId  = Deno.env.get('APNS_TEAM_ID') ?? 'DFW9WG233P';

  // Strip PEM headers/newlines
  const pem = authKey
    .replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----/g, '')
    .replace(/\s/g, '');
  const keyBytes = Uint8Array.from(atob(pem), c => c.charCodeAt(0));

  const key = await crypto.subtle.importKey(
    'pkcs8',
    keyBytes,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );

  const toB64url = (s: string) =>
    btoa(s).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

  const header  = toB64url(JSON.stringify({ alg: 'ES256', kid: keyId }));
  const payload = toB64url(JSON.stringify({ iss: teamId, iat: now }));
  const msg     = `${header}.${payload}`;

  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    new TextEncoder().encode(msg),
  );

  const sigB64 = toB64url(String.fromCharCode(...new Uint8Array(sig)));
  const token  = `${msg}.${sigB64}`;

  _cachedJWT = { token, exp: now + 3500 }; // APNs JWTs valid for ~1 hour
  return token;
}

// ─── APNs sender ─────────────────────────────────────────────────────────────

async function sendAPNs(
  tokens: string[],
  title: string,
  body: string,
  data?: Record<string, unknown>,
): Promise<{ success: number; failure: number; errors: string[] }> {
  if (tokens.length === 0) return { success: 0, failure: 0 };

  const authKey  = Deno.env.get('APNS_AUTH_KEY');
  const keyId    = Deno.env.get('APNS_KEY_ID');
  if (!authKey || !keyId) {
    console.error('[send-push] APNS_AUTH_KEY or APNS_KEY_ID not set');
    return { success: 0, failure: tokens.length };
  }

  const bundleId = Deno.env.get('APNS_BUNDLE_ID') ?? 'com.tawseel.delivery';
  const jwt      = await getAPNsJWT();

  const apnsPayload = JSON.stringify({
    aps: { alert: { title, body }, sound: 'default', 'content-available': 1 },
    ...(data ?? {}),
  });

  let success = 0;
  let failure = 0;
  const errors: string[] = [];

  await Promise.all(
    tokens.map(async (token) => {
      try {
        // Use sandbox for dev builds, production for release builds
        const apnsHost = Deno.env.get('APNS_SANDBOX') === 'false'
          ? 'api.push.apple.com'
          : 'api.development.push.apple.com';
        const res = await fetch(`https://${apnsHost}/3/device/${token}`, {
          method: 'POST',
          headers: {
            authorization: `bearer ${jwt}`,
            'apns-topic': bundleId,
            'apns-push-type': 'alert',
            'apns-priority': '10',
            'content-type': 'application/json',
          },
          body: apnsPayload,
        });
        if (res.status === 200) {
          success++;
        } else {
          const err = await res.json().catch(() => ({}));
          const msg = `APNs ${res.status} reason=${err?.reason} token=${token.slice(0,10)} bundleId=${bundleId} host=${apnsHost}`;
          console.error(`[send-push] ${msg}`);
          errors.push(msg);
          failure++;
        }
      } catch (e) {
        const msg = `fetch error: ${(e as Error).message}`;
        console.error('[send-push] APNs', msg);
        errors.push(msg);
        failure++;
      }
    }),
  );

  return { success, failure, errors };
}

// ─── Supabase REST helper ─────────────────────────────────────────────────────

async function dbQuery(path: string, options?: RequestInit) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1${path}`, {
    ...options,
    headers: {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
      ...(options?.headers ?? {}),
    },
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch { return text; }
}

async function getTokensForUsers(userIds: string[]): Promise<string[]> {
  if (userIds.length === 0) return [];
  const ids = userIds.map(id => `"${id}"`).join(',');
  const rows = await dbQuery(`/device_tokens?user_id=in.(${ids})&select=token`);
  return Array.isArray(rows) ? rows.map((r: any) => r.token) : [];
}

// ─── Main handler ─────────────────────────────────────────────────────────────

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  try {
    const payload = (await req.json()) as Payload;
    if (!payload.title || !payload.body) return json({ error: 'title and body are required' }, 400);

    let tokens: string[] = [];

    if (payload.target === 'all_users') {
      const rows = await dbQuery('/device_tokens?select=token');
      tokens = Array.isArray(rows) ? rows.map((r: any) => r.token) : [];

    } else if (payload.target === 'all_drivers') {
      const rows = await dbQuery('/driver_profiles?select=user_id');
      const ids  = (Array.isArray(rows) ? rows : []).map((r: any) => r.user_id).filter(Boolean);
      tokens = await getTokensForUsers(ids);

    } else if (payload.target === 'all_stores') {
      const rows = await dbQuery('/store_profiles?select=user_id');
      const ids  = (Array.isArray(rows) ? rows : []).map((r: any) => r.user_id).filter(Boolean);
      tokens = await getTokensForUsers(ids);

    } else {
      const userIds = payload.user_ids ?? (payload.user_id ? [payload.user_id] : []);
      tokens = await getTokensForUsers(userIds);
    }

    if (tokens.length === 0) {
      await updateCampaign(payload.campaign_id, 0);
      return json({ ok: true, sent_count: 0 });
    }

    const result = await sendAPNs(tokens, payload.title, payload.body, payload.data);
    await updateCampaign(payload.campaign_id, result.success);

    return json({ ok: true, sent_count: result.success, failed: result.failure, errors: result.errors });

  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});

async function updateCampaign(campaignId: string | undefined, sentCount: number) {
  if (!campaignId) return;
  await dbQuery(`/notification_campaigns?id=eq.${campaignId}`, {
    method: 'PATCH',
    body: JSON.stringify({
      status: 'sent',
      sent_at: new Date().toISOString(),
      sent_count: sentCount,
      updated_at: new Date().toISOString(),
    }),
  });
}

function json(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}
