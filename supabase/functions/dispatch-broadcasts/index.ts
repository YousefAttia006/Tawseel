/**
 * dispatch-broadcasts — fan out admin_broadcasts into notifications + push.
 * Called by pg_cron every minute, or on-demand from admin UI (with broadcast_id).
 * Authorization: service_role key (pg_cron) or admin role.
 */
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  // Authorization: service role (pg_cron) or admin user
  const authHeader = req.headers.get("Authorization") || "";
  const token = authHeader.replace("Bearer ", "");
  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  let authorized = token === SUPABASE_SERVICE_ROLE_KEY;
  if (!authorized) {
    const { data: { user } } = await supabase.auth.getUser(token);
    if (user) {
      const { data: adminRole } = await supabase
        .from("user_roles")
        .select("role")
        .eq("user_id", user.id)
        .eq("role", "admin")
        .maybeSingle();
      authorized = !!adminRole;
    }
  }

  if (!authorized) {
    return new Response(JSON.stringify({ error: "Forbidden" }), {
      status: 403,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  let onlyId: string | null = null;
  try {
    const body = await req.json().catch(() => ({}));
    if (body && typeof body.broadcast_id === "string") {
      onlyId = body.broadcast_id;
    }
  } catch { /* no body */ }

  let query = supabase
    .from("admin_broadcasts")
    .select("*")
    .eq("status", "pending");

  if (onlyId) {
    query = query.eq("id", onlyId);
  } else {
    query = query.or("send_at.is.null,send_at.lte." + new Date().toISOString());
  }

  const { data: broadcasts, error } = await query.limit(20);
  if (error) {
    return new Response(JSON.stringify({ error: error.message }), {
      status: 500,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }

  const results: Array<{ id: string; recipients: number; status: string }> = [];

  for (const b of broadcasts ?? []) {
    try {
      const recipientIds = await resolveAudience(supabase, b);

      if (recipientIds.length === 0) {
        await supabase.from("admin_broadcasts").update({
          status: "failed",
          error: "No recipients matched audience",
          sent_at: new Date().toISOString(),
        }).eq("id", b.id);
        results.push({ id: b.id, recipients: 0, status: "failed" });
        continue;
      }

      // Insert in-app notification rows
      const rows = recipientIds.map((uid: string) => ({
        user_id: uid,
        title: b.title,
        body: b.body,
        type: "admin_broadcast",
      }));

      for (let i = 0; i < rows.length; i += 500) {
        const { error: insErr } = await supabase.from("notifications").insert(rows.slice(i, i + 500));
        if (insErr) throw insErr;
      }

      // Fire push via send-push (service role — authorized)
      let pushWarning: string | null = null;
      try {
        const pushBody: Record<string, unknown> = {
          title: b.title,
          body: b.body,
          data: { type: "admin_broadcast", broadcast_id: b.id },
        };
        if (b.audience === "all" || b.audience === "all_users") {
          pushBody.target = "all_users";
        } else if (b.audience === "drivers") {
          pushBody.target = "all_drivers";
        } else if (b.audience === "stores") {
          pushBody.target = "all_stores";
        } else {
          pushBody.user_ids = recipientIds;
        }

        const pushRes = await supabase.functions.invoke("send-push", { body: pushBody });
        if (pushRes.error) {
          pushWarning = `send-push: ${pushRes.error.message}`;
          console.error(`Push failed for broadcast ${b.id}:`, pushWarning);
        }
      } catch (pushErr) {
        pushWarning = `send-push: ${(pushErr as Error).message}`;
        console.error(`Push failed for broadcast ${b.id}:`, pushErr);
      }

      await supabase.from("admin_broadcasts").update({
        status: "sent",
        recipients_count: recipientIds.length,
        sent_at: new Date().toISOString(),
        error: pushWarning,
      }).eq("id", b.id);

      results.push({ id: b.id, recipients: recipientIds.length, status: "sent" });
    } catch (e) {
      await supabase.from("admin_broadcasts").update({
        status: "failed",
        error: (e as Error).message,
        sent_at: new Date().toISOString(),
      }).eq("id", b.id);
      results.push({ id: b.id, recipients: 0, status: "failed" });
    }
  }

  return new Response(
    JSON.stringify({ processed: results.length, results }),
    { status: 200, headers: { ...CORS, "Content-Type": "application/json" } },
  );
});

async function resolveAudience(
  supabase: ReturnType<typeof createClient>,
  b: { audience: string; target_user_id: string | null },
): Promise<string[]> {
  if (b.audience === "user") {
    return b.target_user_id ? [b.target_user_id] : [];
  }
  if (b.audience === "drivers") {
    const { data } = await supabase.from("user_roles").select("user_id").eq("role", "driver");
    return (data ?? []).map((r: { user_id: string }) => r.user_id);
  }
  if (b.audience === "stores") {
    const { data } = await supabase.from("user_roles").select("user_id").eq("role", "store");
    return (data ?? []).map((r: { user_id: string }) => r.user_id);
  }
  // 'all'
  const { data } = await supabase.from("user_roles").select("user_id");
  return [...new Set((data ?? []).map((r: { user_id: string }) => r.user_id))];
}
