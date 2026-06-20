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

/** Constant-time string comparison to avoid leaking the cron secret via timing. */
function timingSafeEqualStr(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  // Compare against a fixed length so the loop count never depends on input length.
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ (bb[i] ?? 0);
  return diff === 0;
}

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
  if (!timingSafeEqualStr(supplied, expectedSecret)) {
    return json({ error: "unauthorized" }, 401);
  }

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;

  let claimed = 0, sent = 0, uncertain = 0;

  for (let i = 0; i < MAX_JOBS_PER_RUN; i++) {
    // Atomically claim one job (pending/failed -> sending). One worker wins.
    const { data: job, error: claimErr } = await supabase
      .rpc("claim_notification_job");

    if (claimErr) {
      console.error("[drain] claim error:", claimErr.message);
      break;
    }
    if (!job) break; // no more claimable jobs

    claimed++;
    const jobId      = (job as any).job_id      as string;
    const deliveryId = (job as any).delivery_id as string;

    // FPD-007: send-delivery-notification is the SINGLE writer that actually sends
    // the claimed ('sending') job and marks its terminal state (sent/failed/
    // uncertain) based on the real provider outcome. The drain worker never marks
    // 'sent' itself. It only marks 'uncertain' if it cannot get a definitive
    // response (so the claimed job is not left stuck — recover handles the rest).
    try {
      const res = await fetch(`${supabaseUrl}/functions/v1/send-delivery-notification`, {
        method: "POST",
        headers: {
          "Content-Type":  "application/json",
          "Authorization": `Bearer ${Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")}`,
        },
        body: JSON.stringify({ job_id: jobId, delivery_id: deliveryId }),
      });

      if (res.ok) {
        const result = await res.json() as { processed?: number };
        sent += Number(result?.processed ?? 0);
        // Any non-processed outcome was already marked failed/uncertain by the sender.
      } else {
        // No definitive outcome from the sender — mark uncertain (we hold the claim).
        await supabase.rpc("mark_notification_job", {
          p_job_id: jobId, p_status: "uncertain", p_provider_ref: null,
        });
        uncertain++;
      }
    } catch (e) {
      console.error(`[drain] job ${jobId} network error:`, e);
      await supabase.rpc("mark_notification_job", {
        p_job_id: jobId, p_status: "uncertain", p_provider_ref: null,
      }).catch(() => {});
      uncertain++;
    }
  }

  console.log(`[drain-notification-jobs] claimed=${claimed} sent=${sent} uncertain=${uncertain}`);
  return json({ claimed, sent, uncertain });
});
