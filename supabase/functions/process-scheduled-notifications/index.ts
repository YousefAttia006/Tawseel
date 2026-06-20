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

/** Resolve the recipient user IDs for a campaign (mirrors send-push targeting). */
async function resolveCampaignAudience(
  supabase: ReturnType<typeof createClient>,
  campaign: Record<string, unknown>,
): Promise<string[]> {
  const target = campaign.target_type as string;
  if (target === "all_drivers") {
    const { data } = await supabase.from("user_roles").select("user_id").eq("role", "driver");
    return [...new Set((data ?? []).map((r: { user_id: string }) => r.user_id))];
  }
  if (target === "all_stores") {
    const { data } = await supabase.from("user_roles").select("user_id").eq("role", "store");
    return [...new Set((data ?? []).map((r: { user_id: string }) => r.user_id))];
  }
  if (target === "all_users") {
    const { data } = await supabase.from("user_roles").select("user_id");
    return [...new Set((data ?? []).map((r: { user_id: string }) => r.user_id))];
  }
  const ids = campaign.target_ids;
  if (Array.isArray(ids) && ids.length > 0) return [...new Set(ids as string[])];
  return [];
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
    const leaseOwner = `process-sched-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    // Recover any expired leases before claiming new ones
    await supabase.rpc("recover_expired_notification_leases");

    // Atomically claim up to 10 due campaigns (FOR UPDATE SKIP LOCKED — no race condition)
    const { data: claimedIds, error: claimErr } = await supabase.rpc(
      "claim_notification_campaigns",
      { p_lease_owner: leaseOwner, p_limit: 10 },
    );

    if (claimErr) {
      return new Response(JSON.stringify({ error: claimErr.message }), {
        status: 500,
        headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    const ids = (claimedIds as Array<{ id: string }> | null)?.map((r) => r.id) ?? [];
    if (ids.length === 0) {
      return new Response(JSON.stringify({ ok: true, processed: 0 }), {
        headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    // Load full campaign data for the claimed IDs
    const { data: campaigns } = await supabase
      .from("notification_campaigns")
      .select("*")
      .in("id", ids);

    const processed: Array<{ id: string; sent?: number; status: string; error?: string }> = [];

    for (const campaign of campaigns ?? []) {
      try {
        // FPD-010: resolve the recipient set so we can create durable per-recipient
        // records (mirrors admin_broadcasts). Crash-safe: records persist across runs.
        const recipientIds = await resolveCampaignAudience(supabase, campaign as Record<string, unknown>);
        if (recipientIds.length === 0) {
          await supabase.rpc("fail_notification_campaign", { p_id: campaign.id, p_error: "No valid target" });
          processed.push({ id: campaign.id, status: "failed", error: "No valid target" });
          continue;
        }

        // Durable per-recipient records (idempotent insert — no duplicates on retry).
        const recRows = recipientIds.map((uid) => ({
          campaign_id: campaign.id, recipient_user_id: uid, channel: "push", status: "pending",
        }));
        for (let i = 0; i < recRows.length; i += 500) {
          await supabase.from("campaign_send_records")
            .insert(recRows.slice(i, i + 500))
            .onConflict("campaign_id,recipient_user_id,channel")
            .ignoreDuplicates();
        }

        // Atomically claim ONLY 'pending' records (pending -> sending). Never
        // re-send 'uncertain'/'sent'. Concurrent workers can't claim the same row.
        const claimedAt = new Date().toISOString();
        const { data: claimedRecs } = await supabase
          .from("campaign_send_records")
          .update({ status: "sending", lease_owner: leaseOwner, claimed_at: claimedAt, updated_at: claimedAt })
          .eq("campaign_id", campaign.id)
          .eq("channel", "push")
          .eq("status", "pending")
          .select("recipient_user_id");
        const pendingIds = (claimedRecs ?? []).map((r: { recipient_user_id: string }) => r.recipient_user_id);

        const pushBody: Record<string, unknown> = {
          title: campaign.title,
          body: campaign.body,
          data: { type: "campaign", campaign_id: campaign.id },
          campaign_id: campaign.id,
          user_ids: pendingIds,
        };

        // Call send-push as service role (internal call) — only for claimed recipients.
        let sent = 0;
        let pushOk = false;
        if (pendingIds.length > 0) {
          const pushRes = await supabase.functions.invoke("send-push", { body: pushBody });
          sent = (pushRes.data as { sent_count?: number })?.sent_count ?? 0;
          pushOk = !pushRes.error;
        } else {
          pushOk = true; // nothing new to send (all already sent/uncertain)
        }

        // Mark the records we claimed: 'sent' on success, 'uncertain' on failure.
        if (pendingIds.length > 0) {
          await supabase.from("campaign_send_records")
            .update({ status: pushOk ? "sent" : "uncertain",
                      sent_at: pushOk ? new Date().toISOString() : null,
                      updated_at: new Date().toISOString() })
            .eq("campaign_id", campaign.id)
            .eq("channel", "push")
            .eq("status", "sending")
            .in("recipient_user_id", pendingIds);
        }

        const isRecurring = !!campaign.is_recurring;
        const nextSendAt = isRecurring
          ? computeNextSendAt(campaign as Record<string, unknown>, new Date())?.toISOString() ?? null
          : null;

        // Atomic completion via RPC — clears lease, updates status/counters
        await supabase.rpc("complete_notification_campaign", {
          p_id:           campaign.id,
          p_is_recurring: isRecurring,
          p_next_send_at: nextSendAt,
          p_sent_count:   sent,
        });

        processed.push({ id: campaign.id, sent, status: "sent" });
      } catch (err) {
        await supabase.rpc("fail_notification_campaign", {
          p_id: campaign.id, p_error: (err as Error).message,
        });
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
