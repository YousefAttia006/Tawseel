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
      .select("id, store_user_id, driver_user_id, status, payment_status")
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

    // ─── Determine what was actually charged ──────────────────────────────────
    //
    // payment_status is the authoritative server-side confirmation:
    //   'unpaid' → payment was never confirmed server-side (card never charged,
    //              or partial credit applied but card payment never completed)
    //   'paid'   → server confirmed the full payment (card webhook OR full credit)
    //
    // We NEVER issue a card/Paymob refund unless payment_status = 'paid', which
    // prevents double-refunds and free-credit exploits from race conditions.

    // ─── Case A: Payment never confirmed ─────────────────────────────────────
    // The delivery was left in 'pending' state (card payment abandoned). However,
    // partial store credit may have been deducted (credit_offset ledger entries).
    // We must return that credit — but do NOT call Paymob (no card was charged).
    if (delivery.payment_status !== "paid") {
      const { data: offsets } = await supabase
        .from("store_credit_ledger")
        .select("amount")
        .eq("related_delivery_id", delivery_id)
        .eq("transaction_type", "credit_offset");

      const partialCreditApplied = (offsets ?? []).reduce((s: number, r: { amount: number }) => s + Number(r.amount), 0);

      if (partialCreditApplied > 0) {
        const idempotencyKey = `refund-partial-credit-${delivery_id}`;
        const { data: creditData, error: creditError } = await supabase.rpc("apply_store_credit_refund", {
          p_delivery_id: delivery_id,
          p_amount: partialCreditApplied,
          p_idempotency_key: idempotencyKey,
          p_notes: "Cancellation: partial credit returned — card payment was never completed",
        });
        const creditRes = creditData as { success?: boolean; error?: string } | null;
        if (!creditError && creditRes?.success === true) {
          return json({
            success: true, cancelled: true, refunded: true,
            mode: "credit", amount_egp: partialCreditApplied,
          });
        }
        // Could not return credit automatically
        console.error("[refund-delivery] partial credit recovery failed:", creditError, creditRes?.error);
        return json({
          success: true, cancelled: true, refunded: false,
          reason: "requires_manual_review",
          refund_error: "Order cancelled, but we could not automatically return your store credit — our team will handle it.",
        });
      }

      // No credit was applied and card was never charged — clean cancel, no refund due.
      return json({ success: true, cancelled: true, refunded: false, reason: "no_charge" });
    }

    // ─── Case B: Payment confirmed (payment_status = 'paid') ─────────────────
    // Look for a card payment intent (status = 'paid').
    // If none exists, the delivery was paid entirely with store credit.
    const { data: intent } = await supabase
      .from("payment_intents")
      .select("id, user_id, amount_cents, status, refund_status, paymob_transaction_id, paymob_order_id")
      .eq("delivery_id", delivery_id)
      .eq("intent_type", "delivery_payment")
      .eq("status", "paid")
      .maybeSingle();

    // ─── Case C: Fully paid with store credit (no card intent) ───────────────
    if (!intent) {
      const { data: creditPayment } = await supabase
        .from("store_credit_ledger")
        .select("amount")
        .eq("related_delivery_id", delivery_id)
        .eq("transaction_type", "order_payment")
        .maybeSingle();

      const creditAmount = Number(creditPayment?.amount ?? 0);
      if (creditAmount <= 0) {
        // payment_status = 'paid' but no ledger source found — flag for manual review.
        console.error("[refund-delivery] payment_status=paid but no ledger source for delivery", delivery_id);
        return json({
          success: true, cancelled: true, refunded: false,
          reason: "requires_manual_review",
          refund_error: "Order cancelled. Our team will process the refund manually.",
        });
      }

      const idempotencyKey = `refund-full-credit-${delivery_id}`;
      const { data: creditData, error: creditError } = await supabase.rpc("apply_store_credit_refund", {
        p_delivery_id: delivery_id,
        p_amount: creditAmount,
        p_idempotency_key: idempotencyKey,
        p_notes: "Cancellation refund — store credit (originally paid with store credit)",
      });
      const creditRes = creditData as { success?: boolean; error?: string } | null;
      if (!creditError && creditRes?.success === true) {
        return json({
          success: true, cancelled: true, refunded: true,
          mode: "credit", amount_egp: creditAmount,
        });
      }
      if (creditRes?.error?.includes("already been refunded")) {
        return json({ success: true, cancelled: true, refunded: true, reason: "already_processed", refund_status: "credited" });
      }
      console.error("[refund-delivery] full-credit refund failed:", creditError, creditRes?.error);
      return json({
        success: true, cancelled: true, refunded: false,
        reason: "requires_manual_review",
        refund_error: "Order cancelled. Our team will process the credit refund manually.",
      });
    }

    // ─── Case D: Card payment found ──────────────────────────────────────────
    // Atomic refund claim: UPDATE WHERE refund_status IS NULL prevents concurrent refunds.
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

    const cardAmountEgp = claimed.amount_cents / 100;

    // Also check if partial store credit was applied alongside this card payment.
    // If so, return that credit regardless of the chosen mode (credit_offset can't
    // be refunded to a card — it was store credit, so it goes back as store credit).
    const { data: partialOffsets } = await supabase
      .from("store_credit_ledger")
      .select("amount")
      .eq("related_delivery_id", delivery_id)
      .eq("transaction_type", "credit_offset");
    const partialCredit = (partialOffsets ?? []).reduce((s: number, r: { amount: number }) => s + Number(r.amount), 0);

    if (partialCredit > 0) {
      const partialIdempotencyKey = `refund-partial-credit-${delivery_id}`;
      const { data: pcd } = await supabase.rpc("apply_store_credit_refund", {
        p_delivery_id: delivery_id,
        p_amount: partialCredit,
        p_idempotency_key: partialIdempotencyKey,
        p_notes: "Cancellation: partial credit returned alongside card refund",
      });
      const pcRes = pcd as { success?: boolean } | null;
      if (!pcRes?.success) {
        console.error("[refund-delivery] partial credit side-refund failed for delivery", delivery_id);
        // Non-fatal — continue with the card refund below; admin can handle the credit portion.
      }
    }

    if (mode === "credit") {
      // Credit the card amount as store credit instead of issuing a Paymob refund.
      const idempotencyKey = `refund-credit-${claimed.id}`;
      const { data: creditData, error: creditError } = await supabase.rpc("apply_store_credit_refund", {
        p_delivery_id: delivery_id,
        p_amount: cardAmountEgp,
        p_idempotency_key: idempotencyKey,
        p_notes: "Cancellation refund — store credit",
      });
      const creditRes = creditData as { success?: boolean; error?: string } | null;
      if (creditError) {
        await supabase.from("payment_intents").update({ refund_status: null }).eq("id", claimed.id);
        console.error("[refund-delivery] apply_store_credit_refund transport error:", creditError);
        return json({ error: "Failed to apply store credit. Please try again." }, 500);
      }
      if (creditRes?.success !== true) {
        await supabase.from("payment_intents").update({ refund_status: "requires_review" }).eq("id", claimed.id);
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
        credit_applied: cardAmountEgp,
      }).eq("id", claimed.id);

      return json({ success: true, cancelled: true, refunded: true, mode: "credit", amount_egp: cardAmountEgp });
    }

    // mode === "refund" — call Paymob refund API
    const transactionId = claimed.paymob_transaction_id;

    if (!transactionId) {
      await supabase.from("payment_intents").update({ refund_status: "requires_review" }).eq("id", claimed.id);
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
      const isNotFound = refundRes.status === 404 ||
        String(refundData.detail || "").toLowerCase().includes("not found");
      const newState = isNotFound ? "failed" : "requires_review";

      await supabase.from("payment_intents").update({ refund_status: newState }).eq("id", claimed.id);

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

    return json({ success: true, cancelled: true, refunded: true, mode: "refund", amount_egp: cardAmountEgp });
  } catch (err: unknown) {
    console.error("[refund-delivery] error:", err);
    return json({ error: err instanceof Error ? err.message : "Unknown error" }, 500);
  }
});
