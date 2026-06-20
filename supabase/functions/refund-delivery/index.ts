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
      mode: "refund" | "credit";
    };

    if (!delivery_id || !mode) return json({ error: "delivery_id and mode required" }, 400);
    if (mode !== "refund" && mode !== "credit") return json({ error: "mode must be 'refund' or 'credit'" }, 400);

    // Load delivery and authorize the caller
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

    // Cancel the delivery server-side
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

    // Only refund if the payment actually completed (status = 'paid').
    // A 'pending' intent means the card was never charged — cancel only, no refund.
    const { data: intent } = await supabase
      .from("payment_intents")
      .select("id, user_id, amount_cents, status, refund_status, paymob_transaction_id, paymob_order_id")
      .eq("delivery_id", delivery_id)
      .eq("intent_type", "delivery_payment")
      .eq("status", "paid")
      .maybeSingle();

    if (!intent) {
      return json({ success: true, cancelled: true, refunded: false, reason: "no_charge" });
    }

    // Atomic refund claim: UPDATE WHERE refund_status IS NULL prevents concurrent refunds.
    // If this returns 0 rows, another request already claimed or processed the refund.
    const { data: claimed, error: claimErr } = await supabase
      .from("payment_intents")
      .update({ refund_status: "processing" })
      .eq("id", intent.id)
      .is("refund_status", null)
      .select("id, amount_cents, user_id, refund_status, paymob_transaction_id")
      .maybeSingle();

    if (claimErr) {
      console.error("[refund-delivery] refund claim error:", claimErr);
      return json({ error: "Failed to claim refund slot. Please try again." }, 500);
    }

    if (!claimed) {
      // Another request already claimed or completed the refund.
      const { data: latest } = await supabase
        .from("payment_intents")
        .select("refund_status")
        .eq("id", intent.id)
        .maybeSingle();
      const rs = latest?.refund_status;
      if (rs === "refunded" || rs === "credited") {
        return json({ success: true, cancelled: true, refunded: true, reason: "already_processed", refund_status: rs });
      }
      if (rs === "requires_review") {
        return json({ success: true, cancelled: true, refunded: false, reason: "requires_manual_review" });
      }
      if (rs === "failed") {
        return json({ success: true, cancelled: true, refunded: false, reason: "failed" });
      }
      return json({ error: "Refund already in progress. Please try again shortly." }, 409);
    }

    const amountEgp = claimed.amount_cents / 100;

    if (mode === "credit") {
      // Credit is applied via the atomic DB function to avoid double-crediting.
      const idempotencyKey = `refund-credit-${claimed.id}`;
      const { data: creditData, error: creditError } = await supabase.rpc("apply_store_credit_refund", {
        p_delivery_id: delivery_id,
        p_amount: amountEgp,
        p_idempotency_key: idempotencyKey,
        p_notes: "Cancellation refund — store credit",
      });
      // FPD-006: inspect the JSON result — only success === true means refunded.
      const creditRes = creditData as { success?: boolean; error?: string } | null;
      if (creditError) {
        // Transport error: roll back the processing claim so it can be retried.
        await supabase.from("payment_intents").update({ refund_status: null }).eq("id", claimed.id);
        console.error("[refund-delivery] apply_store_credit_refund transport error:", creditError);
        return json({ error: "Failed to apply store credit. Please try again." }, 500);
      }
      if (creditRes?.success !== true) {
        // The function ran but did NOT apply credit (duplicate / not found / invalid).
        // Do NOT mark credited — flag for manual review and preserve the reason.
        await supabase.from("payment_intents")
          .update({ refund_status: "requires_review" }).eq("id", claimed.id);
        console.error("[refund-delivery] credit refund not applied:", creditRes?.error);
        return json({
          success: true, cancelled: true, refunded: false,
          reason: "requires_manual_review", refund_status: "requires_review",
          error: creditRes?.error ?? "credit_not_applied",
        });
      }

      await supabase.from("payment_intents").update({
        refund_status: "credited",
        refunded_at: new Date().toISOString(),
        credit_applied: amountEgp,
      }).eq("id", claimed.id);

      return json({ success: true, cancelled: true, refunded: true, mode: "credit", amount_egp: amountEgp });
    }

    // mode === "refund" — call Paymob refund API
    const transactionId = claimed.paymob_transaction_id;

    if (!transactionId) {
      // No Paymob transaction recorded — flag for manual review (terminal state, not retryable).
      await supabase.from("payment_intents")
        .update({ refund_status: "requires_review" }).eq("id", claimed.id);
      console.error("[refund-delivery] no paymob_transaction_id for intent", claimed.id);
      return json({
        success: true, cancelled: true, refunded: false,
        reason: "requires_manual_review",
        refund_error: "Order cancelled. We couldn't find the card transaction automatically — our team will refund it manually.",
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
        amount_cents: claimed.amount_cents,
      }),
    });

    let refundData: Record<string, unknown> = {};
    try { refundData = await refundRes.json() as Record<string, unknown>; } catch { /* non-JSON */ }
    console.log("[refund-delivery] Paymob refund response:", refundRes.status, JSON.stringify(refundData));

    if (!refundRes.ok || refundData.success === false) {
      // 404 / "not found" → safe to mark failed (no charge exists in Paymob — retryable).
      // Any other Paymob error → requires_review (transaction exists but couldn't be refunded —
      // retrying blindly risks double-refund, so flag for manual action).
      const isNotFound = refundRes.status === 404 ||
        String(refundData.detail || "").toLowerCase().includes("not found");
      const newState = isNotFound ? "failed" : "requires_review";

      await supabase.from("payment_intents")
        .update({ refund_status: newState }).eq("id", claimed.id);

      const msg = String(refundData?.message || refundData?.detail ||
        `Paymob refund failed (HTTP ${refundRes.status})`);
      return json({
        success: true, cancelled: true, refunded: false,
        reason: newState,
        refund_error: msg,
      }, 200);
    }

    await supabase.from("payment_intents").update({
      refund_status: "refunded",
      refunded_at: new Date().toISOString(),
    }).eq("id", claimed.id);

    return json({ success: true, cancelled: true, refunded: true, mode: "refund", amount_egp: amountEgp });
  } catch (err: unknown) {
    console.error("[refund-delivery] error:", err);
    return json({ error: err instanceof Error ? err.message : "Unknown error" }, 500);
  }
});
