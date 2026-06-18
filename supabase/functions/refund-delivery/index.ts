import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    // Auth — allow both store (self-cancel) and admin
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Unauthorized" }, 401);
    const { data: { user }, error: authError } = await supabase.auth.getUser(
      authHeader.replace("Bearer ", ""),
    );
    if (authError || !user) return json({ error: "Unauthorized" }, 401);

    const { delivery_id, mode } = await req.json() as {
      delivery_id: string;
      mode: "refund" | "credit"; // refund = back to card, credit = store credit
    };

    if (!delivery_id || !mode) return json({ error: "delivery_id and mode required" }, 400);

    // ── Load delivery + authorize the caller ──────────────────────────────────
    const { data: delivery } = await supabase
      .from("deliveries")
      .select("id, store_user_id, driver_user_id, status")
      .eq("id", delivery_id)
      .maybeSingle();
    if (!delivery) return json({ error: "Delivery not found" }, 404);

    const isOwner = delivery.store_user_id === user.id;
    let isAdmin = false;
    if (!isOwner) {
      const { data: adminRole } = await supabase
        .from("user_roles")
        .select("role")
        .eq("user_id", user.id)
        .eq("role", "admin")
        .maybeSingle();
      isAdmin = !!adminRole;
    }
    if (!isOwner && !isAdmin) return json({ error: "Not allowed to cancel this delivery" }, 403);

    if (delivery.status === "delivered") {
      return json({ error: "Cannot cancel a delivered order" }, 409);
    }

    // ── Cancel the delivery server-side (bypasses RLS) — ALWAYS succeeds ──────
    // This is the source of truth for status. The client cannot update deliveries
    // directly (no store UPDATE RLS policy), so the cancellation must happen here.
    if (delivery.status !== "cancelled") {
      const { error: cancelErr } = await supabase
        .from("deliveries")
        .update({ status: "cancelled", cancelled_at: new Date().toISOString() })
        .eq("id", delivery_id);
      if (cancelErr) {
        console.error("[refund-delivery] cancel update failed:", cancelErr);
        return json({ error: "Failed to cancel the order. Please try again." }, 500);
      }
      await supabase.from("order_status_history").insert({
        delivery_id,
        status: "cancelled",
        changed_by: user.id,
      });
    }

    // ── Now handle the money (refund to card or store credit) ─────────────────
    // Accept both 'paid' and 'pending' intents (webhook race condition).
    const { data: intent } = await supabase
      .from("payment_intents")
      .select("id, user_id, amount_cents, status, refund_status, paymob_transaction_id, paymob_order_id")
      .eq("delivery_id", delivery_id)
      .eq("intent_type", "delivery_payment")
      .in("status", ["paid", "pending"])
      .maybeSingle();

    // No online charge for this delivery (e.g. cash order) — cancellation done, nothing to refund.
    if (!intent) {
      return json({ success: true, cancelled: true, refunded: false, reason: "no_charge" });
    }
    if (intent.refund_status === "refunded" || intent.refund_status === "credited") {
      return json({ success: true, cancelled: true, refunded: true, reason: "already_processed", refund_status: intent.refund_status });
    }

    const amountEgp = intent.amount_cents / 100;

    if (mode === "credit") {
      const { error: creditError } = await supabase.rpc("increment_store_credit", {
        p_user_id: intent.user_id,
        p_amount: amountEgp,
      });
      if (creditError) {
        // Fallback: manual update
        const { data: sp } = await supabase
          .from("store_profiles")
          .select("store_credit")
          .eq("user_id", intent.user_id)
          .maybeSingle();
        const current = Number(sp?.store_credit ?? 0);
        await supabase
          .from("store_profiles")
          .update({ store_credit: current + amountEgp })
          .eq("user_id", intent.user_id);
      }

      await supabase.from("payment_intents").update({
        refund_status: "credited",
        refunded_at: new Date().toISOString(),
        credit_applied: amountEgp,
      }).eq("id", intent.id);

      return json({ success: true, cancelled: true, refunded: true, mode: "credit", amount_egp: amountEgp });
    }

    // mode === "refund" — call Paymob refund API. The ORDER IS ALREADY CANCELLED;
    // if the refund call fails we report it but do NOT fail the cancellation.
    const transactionId = intent.paymob_transaction_id;
    if (!transactionId) {
      console.error("[refund-delivery] no paymob_transaction_id for intent", intent.id);
      return json({
        success: true,
        cancelled: true,
        refunded: false,
        reason: "no_transaction_id",
        refund_error: "Order cancelled. We couldn't find the card transaction to refund automatically — our team will refund it manually.",
      });
    }

    const secretKey = Deno.env.get("PAYMOB_SECRET_KEY")!;

    const refundRes = await fetch("https://accept.paymob.com/api/acceptance/void_refund/refund", {
      method: "POST",
      headers: {
        "Authorization": `Token ${secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        transaction_id: transactionId,
        amount_cents: intent.amount_cents,
      }),
    });

    let refundData: Record<string, unknown> = {};
    try { refundData = await refundRes.json() as Record<string, unknown>; } catch { /* non-JSON */ }
    console.log("[refund-delivery] Paymob refund response:", refundRes.status, JSON.stringify(refundData));

    if (!refundRes.ok || refundData.success === false) {
      const msg = String(
        (refundData as any)?.message ||
        (refundData as any)?.detail ||
        `Paymob refund failed (HTTP ${refundRes.status})`,
      );
      // Cancellation succeeded; surface the real refund error to the client.
      return json({
        success: true,
        cancelled: true,
        refunded: false,
        reason: "paymob_error",
        refund_error: msg,
      }, 200);
    }

    await supabase.from("payment_intents").update({
      refund_status: "refunded",
      refunded_at: new Date().toISOString(),
    }).eq("id", intent.id);

    return json({ success: true, cancelled: true, refunded: true, mode: "refund", amount_egp: amountEgp });
  } catch (err: unknown) {
    console.error("[refund-delivery] error:", err);
    return json({ error: err instanceof Error ? err.message : "Unknown error" }, 500);
  }
});
