/**
 * send-delivery-notification — processes TRUSTED notification jobs.
 *
 * Notification jobs are created server-side by a trigger on delivery_events
 * (only secured lifecycle RPCs append those). This function does NOT accept a
 * caller-supplied event, recipient, title, or body. The caller passes only a
 * delivery_id (a participant) or a job_id (service_role); all content is derived
 * from the job's server-owned template.
 *
 * Durable dedup (TW-010): each job is claimed pending→sending, sent, then marked
 * sent. A send whose worker crashed stays 'sending' and is later reconciled to
 * 'uncertain' — never blindly resent (the UNIQUE dedup_key also blocks duplicates).
 */
import { createClient } from "jsr:@supabase/supabase-js@2";
import { templateForEvent, renderTemplate } from "../_shared/notification-map.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const supabase = createClient(SUPABASE_URL, SERVICE_KEY);

  const token = (req.headers.get("Authorization") || "").replace("Bearer ", "");
  const isServiceRole = token === SERVICE_KEY;
  let callerId: string | null = null;
  if (!isServiceRole) {
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) return json({ error: "Unauthorized" }, 401);
    callerId = user.id;
  }

  try {
    const { delivery_id, job_id } = await req.json() as { delivery_id?: string; job_id?: string };

    // Resolve the set of jobs to process.
    // FPD-007: a service_role caller passing a specific job_id (the drain worker)
    // may have ALREADY claimed the job (status 'sending'); include that state so
    // the claimed job is actually sent rather than silently skipped.
    const eligible = (isServiceRole && job_id)
      ? ["pending", "failed", "sending"]
      : ["pending", "failed"];
    let jobsQuery = supabase.from("notification_jobs")
      .select("id, delivery_id, recipient_user_id, event_type, status")
      .in("status", eligible);
    if (job_id) jobsQuery = jobsQuery.eq("id", job_id);
    else if (delivery_id) jobsQuery = jobsQuery.eq("delivery_id", delivery_id);
    else return json({ error: "delivery_id or job_id required" }, 400);

    const { data: jobs } = await jobsQuery;
    if (!jobs || jobs.length === 0) return json({ ok: true, processed: 0 });

    // Non-service callers must be a participant of the delivery they trigger.
    if (!isServiceRole) {
      const deliveryIds = [...new Set(jobs.map((j) => j.delivery_id))];
      const { data: dels } = await supabase.from("deliveries")
        .select("id, store_user_id, driver_user_id").in("id", deliveryIds);
      const allowed = new Set((dels ?? [])
        .filter((d) => d.store_user_id === callerId || d.driver_user_id === callerId)
        .map((d) => d.id));
      if (!jobs.every((j) => allowed.has(j.delivery_id))) return json({ error: "Forbidden" }, 403);
    }

    let processed = 0;
    for (const job of jobs) {
      // The drain worker pre-claims (status already 'sending'); only the
      // pending/failed path needs to claim here (one worker wins via the RPC).
      let recipient = job.recipient_user_id as string | undefined;
      let eventType = job.event_type as string | undefined;
      let langRaw: string | undefined;
      let jobDeliveryId = job.delivery_id as string | undefined;

      if (job.status !== "sending") {
        const { data: claim } = await supabase.rpc("claim_notification_job", { p_job_id: job.id });
        const c = claim as { claimed?: boolean; recipient_user_id?: string; template_key?: string;
          language?: string; event_type?: string; delivery_id?: string } | null;
        if (!c?.claimed) continue; // lost the race
        recipient = c.recipient_user_id; eventType = c.event_type;
        langRaw = c.language; jobDeliveryId = c.delivery_id;
      }

      const tmpl = templateForEvent(eventType!);
      if (!tmpl) { await supabase.rpc("mark_notification_job", { p_job_id: job.id, p_status: "failed" }); continue; }
      const lang = (langRaw === "en" ? "en" : "ar") as "ar" | "en";
      const content = renderTemplate(tmpl, lang);

      try {
        // In-app notification (server-derived content only — no OTP/phone/address/free text).
        await supabase.from("notifications").insert({
          user_id: recipient, title: content.title, body: content.body,
          type: eventType, delivery_id: jobDeliveryId,
        });

        const pushRes = await supabase.functions.invoke("send-push", {
          body: { user_id: recipient, title: content.title, body: content.body,
            data: { type: eventType, delivery_id: jobDeliveryId } },
        });

        // FPD-007: never mark 'sent' when zero notifications were actually sent.
        const pushData = pushRes.data as { sent_count?: number; message_id?: string } | null;
        const sentCount = Number(pushData?.sent_count ?? 0);
        if (pushRes.error) {
          // Provider call returned a clear error before acceptance → failed (safe retry).
          await supabase.rpc("mark_notification_job", { p_job_id: job.id, p_status: "failed" });
        } else if (sentCount > 0) {
          const ref = pushData?.message_id ?? `sent:${sentCount}`;
          await supabase.rpc("mark_notification_job", { p_job_id: job.id, p_status: "sent", p_provider_ref: ref });
          processed++;
        } else {
          // Accepted call but zero deliveries (no device tokens / all failed) → not sent.
          await supabase.rpc("mark_notification_job", { p_job_id: job.id, p_status: "failed" });
        }
      } catch (_e) {
        // Outcome uncertain (threw after possibly contacting provider) → reconcile, do not resend.
        await supabase.rpc("mark_notification_job", { p_job_id: job.id, p_status: "uncertain" });
      }
    }

    return json({ ok: true, processed });
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
});
