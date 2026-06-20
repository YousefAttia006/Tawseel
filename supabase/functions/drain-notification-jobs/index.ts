/**
 * drain-notification-jobs — pg_cron-triggered lifecycle notification worker.
 *
 * Called every minute by pg_cron via net.http_post. Claims pending
 * notification_jobs rows atomically (SKIP LOCKED) and dispatches each
 * through send-delivery-notification, one at a time.
 *
 * Security: requests must carry the CRON_DRAIN_SECRET in the Authorization
 * header (set in Supabase Dashboard → Edge Functions → Secrets). Callers
 * without the secret receive 401.
 */
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

const MAX_JOBS_PER_RUN = 20;

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  // ── Authorization ─────────────────────────────────────────────────────────
  const expectedSecret = Deno.env.get("CRON_DRAIN_SECRET");
  if (!expectedSecret) {
    console.error("[drain-notification-jobs] CRON_DRAIN_SECRET not configured");
    return json({ error: "misconfigured" }, 500);
  }
  const authHeader = req.headers.get("Authorization") ?? "";
  const supplied = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : authHeader;
  if (supplied !== expectedSecret) {
    return json({ error: "unauthorized" }, 401);
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;

  let claimed = 0, sent = 0, failed = 0, uncertain = 0;

  for (let i = 0; i < MAX_JOBS_PER_RUN; i++) {
    // Atomically claim one pending job (SKIP LOCKED prevents double-claiming).
    const { data: job, error: claimErr } = await supabase
      .rpc("claim_notification_job");

    if (claimErr) {
      console.error("[drain] claim error:", claimErr.message);
      break;
    }
    if (!job) break; // no more pending jobs

    claimed++;
    const jobId      = (job as any).job_id      as string;
    const deliveryId = (job as any).delivery_id as string;

    try {
      // Forward to existing send-delivery-notification function.
      const res = await fetch(`${supabaseUrl}/functions/v1/send-delivery-notification`, {
        method: "POST",
        headers: {
          "Content-Type":  "application/json",
          "Authorization": `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
        },
        body: JSON.stringify({ delivery_id: deliveryId, job_id: jobId }),
      });

      if (res.ok) {
        const result = await res.json() as { provider_ref?: string };
        await supabase.rpc("mark_notification_job", {
          p_job_id:      jobId,
          p_status:      "sent",
          p_provider_ref: result.provider_ref ?? null,
        });
        sent++;
      } else if (res.status >= 400 && res.status < 500) {
        // Confirmed provider failure — mark failed; will not retry automatically.
        await supabase.rpc("mark_notification_job", {
          p_job_id:      jobId,
          p_status:      "failed",
          p_provider_ref: null,
        });
        failed++;
      } else {
        // Server-side uncertain outcome (5xx) — mark uncertain for Admin review.
        await supabase.rpc("mark_notification_job", {
          p_job_id:      jobId,
          p_status:      "uncertain",
          p_provider_ref: null,
        });
        uncertain++;
      }
    } catch (e) {
      // Network failure — mark uncertain; recover_stuck_notification_jobs can retry.
      console.error(`[drain] job ${jobId} network error:`, e);
      await supabase.rpc("mark_notification_job", {
        p_job_id:      jobId,
        p_status:      "uncertain",
        p_provider_ref: null,
      }).catch(() => {});
      uncertain++;
    }
  }

  console.log(`[drain-notification-jobs] claimed=${claimed} sent=${sent} failed=${failed} uncertain=${uncertain}`);
  return json({ claimed, sent, failed, uncertain });
});
