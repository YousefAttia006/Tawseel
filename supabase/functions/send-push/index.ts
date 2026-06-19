/**
 * send-push — deliver push notifications via APNs (iOS) and FCM HTTP v1 (Android).
 * Reads device tokens from the `device_tokens` table, routes by platform.
 *
 * Authorization: service_role key (internal Edge Function calls) OR admin role only.
 * Stores/Riders cannot call this directly — use send-delivery-notification instead.
 *
 * Required Supabase secrets:
 *   APNS_AUTH_KEY            — full content of the .p8 file (including BEGIN/END lines)
 *   APNS_KEY_ID              — 10-character Key ID from Apple Developer
 *   APNS_TEAM_ID             — Apple Team ID (defaults to DFW9WG233P)
 *   APNS_BUNDLE_ID           — app bundle ID (defaults to com.tawseel.delivery)
 *   FCM_SERVICE_ACCOUNT_JSON — Firebase service account JSON for FCM HTTP v1
 *   FCM_PROJECT_ID           — Firebase project ID
 */

import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

interface Payload {
  user_id?: string;
  user_ids?: string[];
  target?: "all_drivers" | "all_stores" | "all_users";
  title: string;
  body: string;
  data?: Record<string, unknown>;
  campaign_id?: string;
}

// ─── Authorization ────────────────────────────────────────────────────────────

async function authorize(req: Request): Promise<{ ok: boolean; reason?: string }> {
  const authHeader = req.headers.get("Authorization") || "";
  const token = authHeader.replace("Bearer ", "");

  // Allow internal Edge Function calls using the service role key
  if (token === SUPABASE_SERVICE_ROLE_KEY) {
    return { ok: true };
  }

  // Verify as user JWT — must be an admin
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) {
    return { ok: false, reason: "Unauthorized" };
  }

  const { data: adminRole } = await supabase
    .from("user_roles")
    .select("role")
    .eq("user_id", user.id)
    .eq("role", "admin")
    .maybeSingle();

  if (!adminRole) {
    return { ok: false, reason: "Admin role required" };
  }

  return { ok: true };
}

// ─── APNs JWT ────────────────────────────────────────────────────────────────

let _cachedAPNsJWT: { token: string; exp: number } | null = null;

async function getAPNsJWT(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (_cachedAPNsJWT && now < _cachedAPNsJWT.exp - 60) return _cachedAPNsJWT.token;

  const authKey = Deno.env.get("APNS_AUTH_KEY")!;
  const keyId   = Deno.env.get("APNS_KEY_ID")!;
  const teamId  = Deno.env.get("APNS_TEAM_ID") ?? "DFW9WG233P";

  const pem = authKey
    .replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----/g, "")
    .replace(/\s/g, "");
  const keyBytes = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));

  const key = await crypto.subtle.importKey(
    "pkcs8",
    keyBytes,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );

  const toB64url = (s: string) =>
    btoa(s).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");

  const header  = toB64url(JSON.stringify({ alg: "ES256", kid: keyId }));
  const payload = toB64url(JSON.stringify({ iss: teamId, iat: now }));
  const msg     = `${header}.${payload}`;

  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(msg),
  );

  const sigB64 = toB64url(String.fromCharCode(...new Uint8Array(sig)));
  const token  = `${msg}.${sigB64}`;

  _cachedAPNsJWT = { token, exp: now + 3500 };
  return token;
}

// ─── FCM HTTP v1 OAuth2 access token ─────────────────────────────────────────

let _cachedFCMToken: { token: string; exp: number } | null = null;

async function getFCMAccessToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (_cachedFCMToken && now < _cachedFCMToken.exp - 60) return _cachedFCMToken.token;

  const saJson = Deno.env.get("FCM_SERVICE_ACCOUNT_JSON");
  if (!saJson) throw new Error("FCM_SERVICE_ACCOUNT_JSON not configured");

  const sa = JSON.parse(saJson) as {
    client_email: string;
    private_key: string;
    token_uri: string;
  };

  const scope = "https://www.googleapis.com/auth/firebase.messaging";
  const iat = now;
  const exp = now + 3600;

  const toB64url = (s: string) =>
    btoa(s).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");

  const header  = toB64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims  = toB64url(JSON.stringify({
    iss: sa.client_email,
    sub: sa.client_email,
    aud: sa.token_uri,
    iat,
    exp,
    scope,
  }));
  const msg = `${header}.${claims}`;

  const pemKey = sa.private_key
    .replace(/-----BEGIN RSA PRIVATE KEY-----|-----END RSA PRIVATE KEY-----/g, "")
    .replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----/g, "")
    .replace(/\s/g, "");
  const keyBytes = Uint8Array.from(atob(pemKey), (c) => c.charCodeAt(0));

  const key = await crypto.subtle.importKey(
    "pkcs8",
    keyBytes,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(msg));
  const sigB64 = toB64url(String.fromCharCode(...new Uint8Array(sig)));
  const jwt = `${msg}.${sigB64}`;

  const tokenRes = await fetch(sa.token_uri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }),
  });

  const tokenData = await tokenRes.json() as { access_token?: string; expires_in?: number };
  if (!tokenData.access_token) throw new Error("Failed to get FCM access token");

  _cachedFCMToken = { token: tokenData.access_token, exp: now + (tokenData.expires_in ?? 3600) };
  return tokenData.access_token;
}

// ─── APNs sender ─────────────────────────────────────────────────────────────

async function sendAPNs(
  tokens: string[],
  title: string,
  body: string,
  data?: Record<string, unknown>,
): Promise<{ success: number; failure: number }> {
  if (tokens.length === 0) return { success: 0, failure: 0 };

  const authKey = Deno.env.get("APNS_AUTH_KEY");
  const keyId   = Deno.env.get("APNS_KEY_ID");
  if (!authKey || !keyId) {
    console.error("[send-push] APNS_AUTH_KEY or APNS_KEY_ID not set");
    return { success: 0, failure: tokens.length };
  }

  const bundleId = Deno.env.get("APNS_BUNDLE_ID") ?? "com.tawseel.delivery";
  const jwt      = await getAPNsJWT();

  const apnsPayload = JSON.stringify({
    aps: { alert: { title, body }, sound: "default", "content-available": 1 },
    ...(data ?? {}),
  });

  const apnsHost = Deno.env.get("APNS_SANDBOX") === "false"
    ? "api.push.apple.com"
    : "api.development.push.apple.com";

  let success = 0, failure = 0;

  await Promise.all(
    tokens.map(async (token) => {
      try {
        const res = await fetch(`https://${apnsHost}/3/device/${token}`, {
          method: "POST",
          headers: {
            authorization: `bearer ${jwt}`,
            "apns-topic": bundleId,
            "apns-push-type": "alert",
            "apns-priority": "10",
            "content-type": "application/json",
          },
          body: apnsPayload,
        });
        if (res.status === 200) {
          success++;
        } else {
          const err = await res.json().catch(() => ({}));
          // Log only prefix of token — never the full value
          console.error(`[send-push] APNs ${res.status} reason=${err?.reason} token=${token.slice(0, 10)}…`);
          failure++;
        }
      } catch (e) {
        console.error("[send-push] APNs fetch error:", (e as Error).message);
        failure++;
      }
    }),
  );

  return { success, failure };
}

// ─── FCM HTTP v1 sender ───────────────────────────────────────────────────────

async function sendFCM(
  tokens: string[],
  title: string,
  body: string,
  data?: Record<string, unknown>,
): Promise<{ success: number; failure: number }> {
  if (tokens.length === 0) return { success: 0, failure: 0 };

  const projectId = Deno.env.get("FCM_PROJECT_ID");
  if (!projectId) {
    console.error("[send-push] FCM_PROJECT_ID not set");
    return { success: 0, failure: tokens.length };
  }

  let accessToken: string;
  try {
    accessToken = await getFCMAccessToken();
  } catch (e) {
    console.error("[send-push] FCM auth error:", (e as Error).message);
    return { success: 0, failure: tokens.length };
  }

  const url = `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;
  const stringData = data
    ? Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)]))
    : undefined;

  let success = 0, failure = 0;

  await Promise.all(
    tokens.map(async (token) => {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            message: {
              token,
              notification: { title, body },
              android: { priority: "high", notification: { sound: "default" } },
              data: stringData,
            },
          }),
        });
        if (res.ok) {
          success++;
        } else {
          const err = await res.json().catch(() => ({}));
          console.error(`[send-push] FCM ${res.status} token=${token.slice(0, 10)}…`, err?.error?.message);
          failure++;
        }
      } catch (e) {
        console.error("[send-push] FCM fetch error:", (e as Error).message);
        failure++;
      }
    }),
  );

  return { success, failure };
}

// ─── Token lookup ─────────────────────────────────────────────────────────────

async function getTokensForUsers(
  userIds: string[],
): Promise<{ ios: string[]; android: string[] }> {
  if (userIds.length === 0) return { ios: [], android: [] };

  const ids = userIds.map((id) => `"${id}"`).join(",");
  const res = await fetch(
    `${SUPABASE_URL}/rest/v1/device_tokens?user_id=in.(${ids})&select=token,platform`,
    {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      },
    },
  );
  const rows = await res.json() as Array<{ token: string; platform: string }>;
  if (!Array.isArray(rows)) return { ios: [], android: [] };

  return {
    ios: rows.filter((r) => r.platform === "ios").map((r) => r.token),
    android: rows.filter((r) => r.platform === "android").map((r) => r.token),
  };
}

async function getAllTokensByPlatform(
  scope: "all_drivers" | "all_stores" | "all_users",
): Promise<{ ios: string[]; android: string[] }> {
  let profilePath = "";
  if (scope === "all_drivers") profilePath = "/rest/v1/driver_profiles?select=user_id";
  else if (scope === "all_stores") profilePath = "/rest/v1/store_profiles?select=user_id";
  else {
    // all_users: union of drivers + stores
    const [dRes, sRes] = await Promise.all([
      fetch(`${SUPABASE_URL}/rest/v1/driver_profiles?select=user_id`, {
        headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
      }),
      fetch(`${SUPABASE_URL}/rest/v1/store_profiles?select=user_id`, {
        headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
      }),
    ]);
    const [dRows, sRows] = await Promise.all([dRes.json(), sRes.json()]) as [
      Array<{ user_id: string }>,
      Array<{ user_id: string }>,
    ];
    const ids = [...new Set([
      ...(Array.isArray(dRows) ? dRows.map((r) => r.user_id) : []),
      ...(Array.isArray(sRows) ? sRows.map((r) => r.user_id) : []),
    ])];
    return getTokensForUsers(ids);
  }

  const res = await fetch(`${SUPABASE_URL}${profilePath}`, {
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` },
  });
  const rows = await res.json() as Array<{ user_id: string }>;
  const ids = Array.isArray(rows) ? rows.map((r) => r.user_id) : [];
  return getTokensForUsers(ids);
}

// ─── Main handler ─────────────────────────────────────────────────────────────

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  const auth = await authorize(req);
  if (!auth.ok) {
    return new Response(JSON.stringify({ error: auth.reason || "Forbidden" }), {
      status: auth.reason === "Unauthorized" ? 401 : 403,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  try {
    const payload = (await req.json()) as Payload;
    if (!payload.title || !payload.body) {
      return new Response(JSON.stringify({ error: "title and body are required" }), {
        status: 400,
        headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    let tokens: { ios: string[]; android: string[] };

    if (payload.target) {
      tokens = await getAllTokensByPlatform(payload.target);
    } else {
      const userIds = payload.user_ids ?? (payload.user_id ? [payload.user_id] : []);
      tokens = await getTokensForUsers(userIds);
    }

    const [apnsResult, fcmResult] = await Promise.all([
      sendAPNs(tokens.ios, payload.title, payload.body, payload.data),
      sendFCM(tokens.android, payload.title, payload.body, payload.data),
    ]);

    const totalSuccess = apnsResult.success + fcmResult.success;
    const totalFailure = apnsResult.failure + fcmResult.failure;

    if (payload.campaign_id) {
      await fetch(`${SUPABASE_URL}/rest/v1/notification_campaigns?id=eq.${payload.campaign_id}`, {
        method: "PATCH",
        headers: {
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify({
          status: "sent",
          sent_at: new Date().toISOString(),
          sent_count: totalSuccess,
          updated_at: new Date().toISOString(),
        }),
      });
    }

    return new Response(
      JSON.stringify({
        ok: true,
        sent_count: totalSuccess,
        failed: totalFailure,
        ios: apnsResult,
        android: fcmResult,
      }),
      { headers: { ...CORS, "Content-Type": "application/json" } },
    );
  } catch (e) {
    return new Response(
      JSON.stringify({ error: (e as Error).message }),
      { status: 500, headers: { ...CORS, "Content-Type": "application/json" } },
    );
  }
});
