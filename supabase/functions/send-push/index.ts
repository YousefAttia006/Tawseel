/**
 * send-push — APNs (iOS) + FCM HTTP v1 (Android). Routes by device_tokens.platform.
 * De-duplicates tokens so a physical device (which may be registered under
 * multiple user_ids) never receives the same message more than once.
 *
 * APNs environment handling: device tokens differ between App Store/TestFlight
 * builds (production APNs) and Xcode dev builds (sandbox APNs), and both kinds
 * coexist in device_tokens. Each token is tried against the production host
 * first; on BadDeviceToken it is retried against the sandbox host. This makes
 * pushes work for BOTH build types with no APNS_SANDBOX secret needed.
 */
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

interface Payload {
  user_id?: string; user_ids?: string[];
  target?: "all_drivers" | "all_stores" | "all_users" | "all_devices";
  title: string; body: string; data?: Record<string, unknown>; campaign_id?: string;
}

async function authorize(req: Request): Promise<{ ok: boolean; reason?: string }> {
  const token = (req.headers.get("Authorization") || "").replace("Bearer ", "");
  if (token === SUPABASE_SERVICE_ROLE_KEY) return { ok: true };
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) return { ok: false, reason: "Unauthorized" };
  const { data: adminRole } = await supabase.from("user_roles").select("role").eq("user_id", user.id).eq("role", "admin").maybeSingle();
  if (!adminRole) return { ok: false, reason: "Admin role required" };
  return { ok: true };
}

let _cachedAPNsJWT: { token: string; exp: number } | null = null;
async function getAPNsJWT(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (_cachedAPNsJWT && now < _cachedAPNsJWT.exp - 60) return _cachedAPNsJWT.token;
  const authKey = Deno.env.get("APNS_AUTH_KEY")!;
  const keyId = Deno.env.get("APNS_KEY_ID")!;
  const teamId = Deno.env.get("APNS_TEAM_ID") ?? "DFW9WG233P";
  const pem = authKey.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----/g, "").replace(/\s/g, "");
  const keyBytes = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", keyBytes, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const toB64url = (s: string) => btoa(s).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  const header = toB64url(JSON.stringify({ alg: "ES256", kid: keyId }));
  const payload = toB64url(JSON.stringify({ iss: teamId, iat: now }));
  const msg = `${header}.${payload}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(msg));
  const sigB64 = toB64url(String.fromCharCode(...new Uint8Array(sig)));
  const token = `${msg}.${sigB64}`;
  _cachedAPNsJWT = { token, exp: now + 3500 };
  return token;
}

let _cachedFCMToken: { token: string; exp: number } | null = null;
async function getFCMAccessToken(): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  if (_cachedFCMToken && now < _cachedFCMToken.exp - 60) return _cachedFCMToken.token;
  const saJson = Deno.env.get("FCM_SERVICE_ACCOUNT_JSON");
  if (!saJson) throw new Error("FCM_SERVICE_ACCOUNT_JSON not configured");
  const sa = JSON.parse(saJson) as { client_email: string; private_key: string; token_uri: string };
  const exp = now + 3600;
  const toB64url = (s: string) => btoa(s).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
  const header = toB64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = toB64url(JSON.stringify({ iss: sa.client_email, sub: sa.client_email, aud: sa.token_uri, iat: now, exp, scope: "https://www.googleapis.com/auth/firebase.messaging" }));
  const msg = `${header}.${claims}`;
  const pemKey = sa.private_key.replace(/-----BEGIN RSA PRIVATE KEY-----|-----END RSA PRIVATE KEY-----/g, "").replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----/g, "").replace(/\s/g, "");
  const keyBytes = Uint8Array.from(atob(pemKey), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", keyBytes, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(msg));
  const sigB64 = toB64url(String.fromCharCode(...new Uint8Array(sig)));
  const jwt = `${msg}.${sigB64}`;
  const tokenRes = await fetch(sa.token_uri, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: jwt }) });
  const tokenData = await tokenRes.json() as { access_token?: string; expires_in?: number };
  if (!tokenData.access_token) throw new Error("Failed to get FCM access token: " + JSON.stringify(tokenData));
  _cachedFCMToken = { token: tokenData.access_token, exp: now + (tokenData.expires_in ?? 3600) };
  return tokenData.access_token;
}

const APNS_PROD_HOST = "api.push.apple.com";
const APNS_SANDBOX_HOST = "api.development.push.apple.com";

async function sendAPNs(tokens: string[], title: string, body: string, data?: Record<string, unknown>) {
  if (tokens.length === 0) return { success: 0, failure: 0, errors: [] as string[] };
  const authKey = Deno.env.get("APNS_AUTH_KEY"); const keyId = Deno.env.get("APNS_KEY_ID");
  if (!authKey || !keyId) return { success: 0, failure: tokens.length, errors: ["APNS not set"] };
  const bundleId = Deno.env.get("APNS_BUNDLE_ID") ?? "com.tawseel.delivery";
  const jwt = await getAPNsJWT();
  const apnsPayload = JSON.stringify({ aps: { alert: { title, body }, sound: "default", "content-available": 1 }, ...(data ?? {}) });

  const postTo = async (host: string, token: string) =>
    fetch(`https://${host}/3/device/${token}`, {
      method: "POST",
      headers: { authorization: `bearer ${jwt}`, "apns-topic": bundleId, "apns-push-type": "alert", "apns-priority": "10", "content-type": "application/json" },
      body: apnsPayload,
    });

  // Any of these reasons mean "this token belongs to the other APNs
  // environment" — Apple uses different wording depending on the mismatch
  // (BadDeviceToken for cert-based mismatches, BadEnvironmentKeyInToken for
  // token/JWT-based ones seen with Xcode dev-build tokens hitting prod).
  const ENV_MISMATCH_REASONS = new Set(["BadDeviceToken", "BadEnvironmentKeyInToken"]);

  let success = 0, failure = 0; const errors: string[] = [];
  await Promise.all(tokens.map(async (token) => {
    try {
      // Production first (App Store / TestFlight builds), sandbox fallback
      // (Xcode dev builds).
      let res = await postTo(APNS_PROD_HOST, token);
      if (res.status !== 200) {
        const err = await res.json().catch(() => ({})) as { reason?: string };
        if (err?.reason && ENV_MISMATCH_REASONS.has(err.reason)) {
          res = await postTo(APNS_SANDBOX_HOST, token);
          if (res.status === 200) { success++; return; }
          const err2 = await res.json().catch(() => ({})) as { reason?: string };
          errors.push(`APNs ${res.status} reason=${err2?.reason} (both envs) token=${token.slice(0, 10)}…`);
          failure++;
          return;
        }
        errors.push(`APNs ${res.status} reason=${err?.reason} token=${token.slice(0, 10)}… host=${APNS_PROD_HOST}`);
        failure++;
        return;
      }
      success++;
    } catch (e) { errors.push(`APNs fetch error: ${(e as Error).message}`); failure++; }
  }));
  return { success, failure, errors };
}

async function sendFCM(tokens: string[], title: string, body: string, data?: Record<string, unknown>) {
  if (tokens.length === 0) return { success: 0, failure: 0, errors: [] as string[] };
  const projectId = Deno.env.get("FCM_PROJECT_ID");
  if (!projectId) return { success: 0, failure: tokens.length, errors: ["FCM_PROJECT_ID not set"] };
  let accessToken: string;
  try { accessToken = await getFCMAccessToken(); } catch (e) { return { success: 0, failure: tokens.length, errors: [`FCM auth error: ${(e as Error).message}`] }; }
  const url = `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`;
  const stringData = data ? Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)])) : undefined;
  let success = 0, failure = 0; const errors: string[] = [];
  await Promise.all(tokens.map(async (token) => {
    try {
      const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" }, body: JSON.stringify({ message: { token, notification: { title, body }, android: { priority: "high", notification: { sound: "default" } }, data: stringData } }) });
      if (res.ok) success++; else { const err = await res.json().catch(() => ({})) as { error?: { message?: string; status?: string } }; errors.push(`FCM ${res.status} token=${token.slice(0,10)}… error=${err?.error?.message} status=${err?.error?.status}`); failure++; }
    } catch (e) { errors.push(`FCM fetch error: ${(e as Error).message}`); failure++; }
  }));
  return { success, failure, errors };
}

async function getTokensForUsers(userIds: string[]): Promise<{ ios: string[]; android: string[] }> {
  if (userIds.length === 0) return { ios: [], android: [] };
  const res = await fetch(`${SUPABASE_URL}/rest/v1/device_tokens?user_id=in.(${userIds.join(",")})&select=token,platform`, { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } });
  const rows = await res.json() as Array<{ token: string; platform: string }>;
  if (!Array.isArray(rows)) return { ios: [], android: [] };
  // De-dup: the same physical device can be registered under multiple user_ids
  // (e.g. shared test phone), which would otherwise send the same push twice.
  const ios = [...new Set(rows.filter((r) => r.platform === "ios").map((r) => r.token))];
  const android = [...new Set(rows.filter((r) => r.platform === "android").map((r) => r.token))];
  return { ios, android };
}

async function getAllTokensByPlatform(scope: "all_drivers" | "all_stores" | "all_users"): Promise<{ ios: string[]; android: string[] }> {
  let profilePath = "";
  if (scope === "all_drivers") profilePath = "/rest/v1/driver_profiles?select=user_id";
  else if (scope === "all_stores") profilePath = "/rest/v1/store_profiles?select=user_id";
  else {
    const [dRes, sRes] = await Promise.all([
      fetch(`${SUPABASE_URL}/rest/v1/driver_profiles?select=user_id`, { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } }),
      fetch(`${SUPABASE_URL}/rest/v1/store_profiles?select=user_id`, { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } }),
    ]);
    const [dRows, sRows] = await Promise.all([dRes.json(), sRes.json()]) as [Array<{ user_id: string }>, Array<{ user_id: string }>];
    const ids = [...new Set([...(Array.isArray(dRows) ? dRows.map((r) => r.user_id) : []), ...(Array.isArray(sRows) ? sRows.map((r) => r.user_id) : [])])];
    return getTokensForUsers(ids);
  }
  const res = await fetch(`${SUPABASE_URL}${profilePath}`, { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } });
  const rows = await res.json() as Array<{ user_id: string }>;
  const ids = Array.isArray(rows) ? [...new Set(rows.map((r) => r.user_id))] : [];
  return getTokensForUsers(ids);
}

// "all_devices" — every device with the app installed, including ones that
// never signed up (anonymous_device_tokens has no user linkage). Kept as a
// separate function so the existing all_drivers/all_stores/all_users path
// above is completely untouched.
async function getAllDeviceTokensIncludingAnonymous(): Promise<{ ios: string[]; android: string[] }> {
  const [regRes, anonRes] = await Promise.all([
    fetch(`${SUPABASE_URL}/rest/v1/device_tokens?select=token,platform`, { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } }),
    fetch(`${SUPABASE_URL}/rest/v1/anonymous_device_tokens?select=token,platform`, { headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}` } }),
  ]);
  const [regRows, anonRows] = await Promise.all([regRes.json(), anonRes.json()]) as [Array<{ token: string; platform: string }>, Array<{ token: string; platform: string }>];
  const all = [...(Array.isArray(regRows) ? regRows : []), ...(Array.isArray(anonRows) ? anonRows : [])];
  // De-dup by token: a device that later signs up has rows in BOTH tables
  // (its old anonymous row isn't deleted), so this Set prevents a double send.
  const ios = [...new Set(all.filter((r) => r.platform === "ios").map((r) => r.token))];
  const android = [...new Set(all.filter((r) => r.platform === "android").map((r) => r.token))];
  return { ios, android };
}

// Runtime config diagnostics — reports MISSING/mismatched configuration by name
// only. Never returns secret values. Callers pass which platforms actually have
// tokens so we only warn about config that is actually needed for this send.
function configDiagnostics(needIOS: boolean, needAndroid: boolean): string[] {
  const issues: string[] = [];
  if (needIOS) {
    if (!Deno.env.get("APNS_AUTH_KEY")) issues.push("APNs config missing: APNS_AUTH_KEY not set");
    if (!Deno.env.get("APNS_KEY_ID")) issues.push("APNs config missing: APNS_KEY_ID not set");
  }
  if (needAndroid) {
    if (!Deno.env.get("FCM_PROJECT_ID")) issues.push("FCM config missing: FCM_PROJECT_ID not set");
    const saJson = Deno.env.get("FCM_SERVICE_ACCOUNT_JSON");
    if (!saJson) {
      issues.push("FCM config missing: FCM_SERVICE_ACCOUNT_JSON not set");
    } else {
      try {
        const sa = JSON.parse(saJson) as { project_id?: string };
        const pid = Deno.env.get("FCM_PROJECT_ID");
        if (pid && sa.project_id && sa.project_id !== pid) {
          // Names/mismatch only — do not print either project id value verbatim.
          issues.push("FCM config mismatch: FCM_PROJECT_ID does not match the service account's project_id");
        }
      } catch {
        issues.push("FCM config invalid: FCM_SERVICE_ACCOUNT_JSON is not valid JSON");
      }
    }
  }
  return issues;
}

async function patchCampaign(campaignId: string, status: string, sentCount: number) {
  await fetch(`${SUPABASE_URL}/rest/v1/notification_campaigns?id=eq.${campaignId}`, {
    method: "PATCH",
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`, "Content-Type": "application/json", Prefer: "return=minimal" },
    body: JSON.stringify({ status, sent_at: new Date().toISOString(), sent_count: sentCount, updated_at: new Date().toISOString() }),
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const auth = await authorize(req);
  if (!auth.ok) return new Response(JSON.stringify({ error: auth.reason || "Forbidden" }), { status: auth.reason === "Unauthorized" ? 401 : 403, headers: { ...CORS, "Content-Type": "application/json" } });
  try {
    const payload = (await req.json()) as Payload;
    if (!payload.title || !payload.body) return new Response(JSON.stringify({ error: "title and body are required" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
    let tokens: { ios: string[]; android: string[] };
    if (payload.target === "all_devices") tokens = await getAllDeviceTokensIncludingAnonymous();
    else if (payload.target) tokens = await getAllTokensByPlatform(payload.target);
    else { const userIds = payload.user_ids ?? (payload.user_id ? [payload.user_id] : []); tokens = await getTokensForUsers(userIds); }

    const totalRecipients = tokens.ios.length + tokens.android.length;

    // No device tokens for the chosen recipients → this is NOT a success.
    // Do not mark the campaign "sent"; report it honestly so the admin knows.
    if (totalRecipients === 0) {
      if (payload.campaign_id) await patchCampaign(payload.campaign_id, "failed", 0);
      return new Response(JSON.stringify({
        ok: false,
        success: false,
        status: "no_recipients",
        sent_count: 0,
        failed: 0,
        errors: ["No device tokens found for the selected recipients. The target users must have opened the mobile app (and granted notification permission) at least once so their device registered a token."],
        ios: { success: 0, failure: 0 },
        android: { success: 0, failure: 0 },
      }), { headers: { ...CORS, "Content-Type": "application/json" } });
    }

    const [apnsResult, fcmResult] = await Promise.all([
      sendAPNs(tokens.ios, payload.title, payload.body, payload.data),
      sendFCM(tokens.android, payload.title, payload.body, payload.data),
    ]);
    const totalSuccess = apnsResult.success + fcmResult.success;
    const totalFailure = apnsResult.failure + fcmResult.failure;
    // Surface sanitized config problems relevant to the platforms we tried.
    const configIssues = configDiagnostics(tokens.ios.length > 0, tokens.android.length > 0);
    const allErrors = [...apnsResult.errors, ...fcmResult.errors, ...configIssues];

    const success = totalSuccess > 0;
    const status = success ? "sent" : "failed";
    if (payload.campaign_id) await patchCampaign(payload.campaign_id, status, totalSuccess);

    return new Response(JSON.stringify({
      ok: success,
      success,
      status,
      sent_count: totalSuccess,
      failed: totalFailure,
      errors: allErrors,
      ios: { success: apnsResult.success, failure: apnsResult.failure },
      android: { success: fcmResult.success, failure: fcmResult.failure },
    }), { headers: { ...CORS, "Content-Type": "application/json" } });
  } catch (e) {
    return new Response(JSON.stringify({ error: (e as Error).message }), { status: 500, headers: { ...CORS, "Content-Type": "application/json" } });
  }
});
