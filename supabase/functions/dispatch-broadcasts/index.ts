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

  const leaseOwner = `dispatch-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  // Atomically claim broadcasts to process (FOR UPDATE SKIP LOCKED — no duplicate sends)
  let claimedIds: string[];
  if (onlyId) {
    // Single specific broadcast — claim it if still pending
    const { data: claimed } = await supabase.rpc("claim_admin_broadcasts", {
      p_lease_owner: leaseOwner,
      p_limit: 1,
    });
    const all = (claimed as Array<{ id: string }> | null)?.map((r) => r.id) ?? [];
    claimedIds = onlyId && all.includes(onlyId) ? [onlyId] : all;
    if (onlyId && claimedIds.length === 0) {
      // Already claimed or not pending — check current status
      const { data: existing } = await supabase
        .from("admin_broadcasts").select("id, status").eq("id", onlyId).maybeSingle();
      if (existing?.status === "sent") {
        return new Response(JSON.stringify({ processed: 0, results: [], reason: "already_sent" }),
          { status: 200, headers: { ...CORS, "Content-Type": "application/json" } });
      }
    }
  } else {
    const { data: claimed, error: claimErr } = await supabase.rpc("claim_admin_broadcasts", {
      p_lease_owner: leaseOwner,
      p_limit: 20,
    });
    if (claimErr) {
      return new Response(JSON.stringify({ error: claimErr.message }), {
        status: 500, headers: { ...CORS, "Content-Type": "application/json" },
      });
    }
    claimedIds = (claimed as Array<{ id: string }> | null)?.map((r) => r.id) ?? [];
  }

  if (claimedIds.length === 0) {
    return new Response(JSON.stringify({ processed: 0, results: [] }),
      { status: 200, headers: { ...CORS, "Content-Type": "application/json" } });
  }

  const { data: broadcasts } = await supabase
    .from("admin_broadcasts").select("*").in("id", claimedIds);

  const results: Array<{ id: string; recipients: number; status: string; push?: string }> = [];

  for (const b of broadcasts ?? []) {
    try {
      const recipientIds = await resolveAudience(supabase, b);

      if (recipientIds.length === 0) {
        await supabase.rpc("fail_admin_broadcast", { p_id: b.id, p_error: "No recipients matched audience" });
        results.push({ id: b.id, recipients: 0, status: "failed" });
        continue;
      }

      // ── Durable per-recipient send records (TW-010) ────────────────────────
      // Insert one record per recipient with ON CONFLICT DO NOTHING so retries
      // never create duplicates. Only send push to recipients whose record is
      // NOT already 'sent' — prevents double-push on worker restart/retry.
      const sendRecordRows = recipientIds.map((uid: string) => ({
        broadcast_id: b.id,
        recipient_user_id: uid,
        channel: "push",
        status: "pending",
      }));
      for (let i = 0; i < sendRecordRows.length; i += 500) {
        await supabase.from("broadcast_send_records")
          .upsert(sendRecordRows.slice(i, i + 500), {
            onConflict: "broadcast_id,recipient_user_id,channel",
            ignoreDuplicates: true,
          });
      }

      // FPD-010: atomically claim ONLY 'pending' records (pending -> sending).
      // This single UPDATE is the per-record claim: concurrent workers cannot
      // claim the same row, and 'uncertain'/'failed'/'sent' rows are NOT picked up
      // — uncertain records are never auto-resent.
      const claimedAt = new Date().toISOString();
      const { data: claimedRecords } = await supabase
        .from("broadcast_send_records")
        .update({ status: "sending", lease_owner: leaseOwner, claimed_at: claimedAt, updated_at: claimedAt })
        .eq("broadcast_id", b.id)
        .eq("channel", "push")
        .eq("status", "pending")
        .select("recipient_user_id");
      const pendingIds = (claimedRecords ?? []).map((r: { recipient_user_id: string }) => r.recipient_user_id);

      // Insert in-app notification rows (idempotent by design — notifications are append-only)
      if (pendingIds.length > 0) {
        const rows = pendingIds.map((uid: string) => ({
          user_id: uid,
          title: b.title,
          body: b.body,
          type: "admin_broadcast",
        }));
        for (let i = 0; i < rows.length; i += 500) {
          const { error: insErr } = await supabase.from("notifications").insert(rows.slice(i, i + 500));
          if (insErr) console.error(`[dispatch-broadcasts] notifications insert warning:`, insErr.message);
        }
      }

      // Fire push via send-push (service role — authorized)
      // pushOk requires at least one push ACCEPTED by APNs/FCM — a 200 response
      // where every device failed is NOT success (that masking hid real outages).
      let pushOk = false;
      let pushSummary: string | null = null;
      try {
        const pushBody: Record<string, unknown> = {
          title: b.title,
          body: b.body,
          data: { type: "admin_broadcast", broadcast_id: b.id },
          user_ids: pendingIds.length > 0 ? pendingIds : undefined,
        };
        // If all recipients already sent, skip push entirely
        if (pendingIds.length > 0) {
          const pushRes = await supabase.functions.invoke("send-push", { body: pushBody });
          if (pushRes.error) {
            pushSummary = `send-push error: ${pushRes.error.message}`;
            console.error(`[dispatch-broadcasts] push failed for ${b.id}:`, pushRes.error.message);
          } else {
            const d = pushRes.data as { sent_count?: number; failed?: number; errors?: string[] } | null;
            const sent = d?.sent_count ?? 0;
            const failed = d?.failed ?? 0;
            pushOk = sent > 0 || failed === 0;
            if (failed > 0) {
              pushSummary = `push: ${sent} delivered, ${failed} failed — ${(d?.errors ?? []).slice(0, 3).join("; ")}`;
              console.error(`[dispatch-broadcasts] partial/total push failure for ${b.id}: ${pushSummary}`);
            }
          }
        } else {
          pushOk = true; // nothing to send — already fully sent
        }
      } catch (pushErr) {
        pushSummary = `push threw: ${(pushErr as Error).message}`;
        console.error(`[dispatch-broadcasts] push threw for ${b.id}:`, pushErr);
      }

      // Mark the records WE claimed: 'sent' on success, 'uncertain' on push
      // failure (uncertain = crash/ambiguous; do not blindly resend — Admin review).
      // Scoped to status='sending' so we only transition rows from this claim.
      if (pendingIds.length > 0) {
        const markStatus = pushOk ? "sent" : "uncertain";
        await supabase
          .from("broadcast_send_records")
          .update({ status: markStatus, sent_at: pushOk ? new Date().toISOString() : null, updated_at: new Date().toISOString() })
          .eq("broadcast_id", b.id)
          .eq("channel", "push")
          .eq("status", "sending")
          .in("recipient_user_id", pendingIds);
      }

      // Atomic completion — clears lease
      await supabase.rpc("complete_admin_broadcast", { p_id: b.id, p_sent_count: recipientIds.length });
      // Surface the real push outcome on the broadcast row so the Admin UI
      // shows failures instead of a silent "sent".
      if (pushSummary) {
        await supabase.from("admin_broadcasts").update({ error: pushSummary }).eq("id", b.id);
      }
      results.push({ id: b.id, recipients: recipientIds.length, status: "sent", push: pushSummary ?? "ok" });
    } catch (e) {
      await supabase.rpc("fail_admin_broadcast", { p_id: b.id, p_error: (e as Error).message });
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
