/**
 * process-scheduled-notifications — fires due notification_campaigns.
 * Called by pg_cron every minute. Routes through send-push (APNs + FCM HTTP v1).
 * Authorization: service_role key (pg_cron) or admin role.
 */

import { createClient } from "jsr:@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function computeNextSendAt(campaign: Record<string, unknown>, afterDate: Date): Date | null {
  const days = (campaign.recurring_days as number[]) ?? [];
  const timesPerDay = (campaign.recurring_times_per_day as number) ?? 1;
  const times = [
    campaign.recurring_time_1,
    campaign.recurring_time_2,
    campaign.recurring_time_3,
  ].filter(Boolean).slice(0, timesPerDay) as string[];

  if (days.length === 0 || times.length === 0) return null;

  for (let dayOffset = 0; dayOffset < 14; dayOffset++) {
    const candidate = new Date(afterDate);
    candidate.setDate(candidate.getDate() + dayOffset);
    const dow = candidate.getDay();
    if (!days.includes(dow)) continue;

    for (const t of times) {
      const [h, m] = t.split(":").map(Number);
      const dt = new Date(candidate);
      dt.setHours(h, m, 0, 0);
      if (dt > afterDate) {
        if (campaign.recurring_until) {
          const until = new Date(campaign.recurring_until as string);
          until.setHours(23, 59, 59, 999);
          if (dt > until) return null;
        }
        return dt;
      }
    }
  }
  return null;
}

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

  try {
    const now = new Date().toISOString();

    const { data: campaigns, error } = await supabase
      .from("notification_campaigns")
      .select("*")
      .or(`and(status.eq.scheduled,scheduled_for.lte.${now}),and(status.eq.recurring,next_send_at.lte.${now})`);

    if (error) {
      return new Response(JSON.stringify({ error: error.message }), {
        status: 500,
        headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    if (!Array.isArray(campaigns) || campaigns.length === 0) {
      return new Response(JSON.stringify({ ok: true, processed: 0 }), {
        headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    const processed: Array<{ id: string; sent?: number; status: string; error?: string }> = [];

    for (const campaign of campaigns) {
      try {
        const pushBody: Record<string, unknown> = {
          title: campaign.title,
          body: campaign.body,
          data: { type: "campaign", campaign_id: campaign.id },
          campaign_id: campaign.id,
        };

        const target = campaign.target_type as string;
        if (target === "all_drivers") {
          pushBody.target = "all_drivers";
        } else if (target === "all_stores") {
          pushBody.target = "all_stores";
        } else if (target === "all_users") {
          pushBody.target = "all_users";
        } else if (Array.isArray(campaign.target_ids) && campaign.target_ids.length > 0) {
          pushBody.user_ids = campaign.target_ids;
        } else {
          // No valid target — skip
          await supabase.from("notification_campaigns").update({
            status: "failed",
            updated_at: new Date().toISOString(),
          }).eq("id", campaign.id);
          processed.push({ id: campaign.id, status: "failed", error: "No valid target" });
          continue;
        }

        // Call send-push as service role (internal call)
        const pushRes = await supabase.functions.invoke("send-push", { body: pushBody });
        const sent = (pushRes.data as { sent_count?: number })?.sent_count ?? 0;

        if (campaign.is_recurring) {
          const next = computeNextSendAt(campaign as Record<string, unknown>, new Date());
          await supabase.from("notification_campaigns").update({
            last_sent_at: new Date().toISOString(),
            total_sends: ((campaign.total_sends as number) ?? 0) + 1,
            sent_count: sent,
            next_send_at: next ? next.toISOString() : null,
            status: next ? "recurring" : "sent",
            updated_at: new Date().toISOString(),
          }).eq("id", campaign.id);
        } else {
          await supabase.from("notification_campaigns").update({
            status: "sent",
            sent_at: new Date().toISOString(),
            sent_count: sent,
            updated_at: new Date().toISOString(),
          }).eq("id", campaign.id);
        }

        processed.push({ id: campaign.id, sent, status: "sent" });
      } catch (err) {
        await supabase.from("notification_campaigns").update({
          status: "failed",
          updated_at: new Date().toISOString(),
        }).eq("id", campaign.id);
        processed.push({ id: campaign.id, status: "failed", error: (err as Error).message });
      }
    }

    return new Response(JSON.stringify({ ok: true, processed }), {
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: (e as Error).message }), {
      status: 500,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
});
