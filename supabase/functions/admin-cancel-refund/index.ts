/**
 * admin-cancel-refund — the single Admin cancellation/refund service.
 *
 * The Admin sends only: delivery_id, refund_method ('card'|'store_credit'|'none'),
 * reason, idempotency_key. The client never sends the refundable amount — the
 * server determines it from the paid payment intent.
 *
 * Backend steps (atomic where it matters):
 *   admin_cancel_delivery  — admin check, lock delivery, validate state, cancel,
 *                            determine paid/refundable amount, claim refund slot.
 *   rider reset            — assigned rider returned to online.
 *   refund                 — store credit (atomic, once) OR Paymob refund (once).
 *   admin_complete_cancel_refund — record the truthful provider outcome.
 *
 * Statuses returned: requested | processing | completed | failed | requires_review.
 * Never reports "completed" before provider confirmation.
 */
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { mapPaymobRefundOutcome } from "../_shared/refund-outcome.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const service = createClient(url, serviceKey);

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Unauthorized" }, 401);
    const token = authHeader.replace("Bearer ", "");

    const { data: { user }, error: authErr } = await service.auth.getUser(token);
    if (authErr || !user) return json({ error: "Unauthorized" }, 401);

    // Verify Admin role
    const { data: role } = await service.from("user_roles")
      .select("role").eq("user_id", user.id).eq("role", "admin").maybeSingle();
    if (!role) return json({ error: "Forbidden" }, 403);

    const { delivery_id, refund_method = "card", reason, idempotency_key } = await req.json() ?? {};
    if (!delivery_id || !reason) return json({ error: "delivery_id and reason are required" }, 400);
    if (!["card", "store_credit", "none"].includes(refund_method)) {
      return json({ error: "invalid_refund_method" }, 400);
    }

    // JWT-scoped client so the SECURITY DEFINER RPCs see auth.uid() = this admin.
    const asAdmin = createClient(url, anonKey, {
      global: { headers: { Authorization: `Bearer ${token}` } },
    });

    const refundMode = refund_method === "none" ? "none"
                     : refund_method === "store_credit" ? "credit" : "refund";

    // Capture the assigned rider before cancellation (for state reset).
    const { data: delRow } = await service.from("deliveries")
      .select("driver_user_id").eq("id", delivery_id).maybeSingle();

    // ── Cancel + claim refund slot (atomic, admin-checked) ─────────────────────
    const { data: cancelData, error: cancelErr } = await asAdmin.rpc("admin_cancel_delivery", {
      p_delivery_id: delivery_id, p_refund_mode: refundMode, p_reason: reason,
    });
    if (cancelErr) return json({ error: cancelErr.message }, 500);
    const c = cancelData as {
      ok: boolean; error?: string; cancelled?: boolean; has_charge?: boolean;
      refund_needed?: boolean; intent_id?: string; amount_cents?: number;
      amount_egp?: number; paymob_transaction_id?: string | null; note?: string;
    };
    if (!c.ok) return json({ error: c.error, note: c.note }, 409);

    // ── Reset assigned rider to online ─────────────────────────────────────────
    if (delRow?.driver_user_id) {
      await service.from("driver_profiles")
        .update({ driver_status: "online" })
        .eq("user_id", delRow.driver_user_id)
        .eq("driver_status", "on_delivery");
    }

    // No charge / no refund requested → cancellation complete.
    if (!c.refund_needed) {
      return json({ status: "completed", cancelled: true, refunded: false,
        reason: c.has_charge ? "no_refund_requested" : "no_charge" });
    }

    const amountEgp = Number(c.amount_egp ?? 0);
    const intentId = c.intent_id!;

    // ── Store-credit refund (atomic, idempotent) ──────────────────────────────
    if (refundMode === "credit") {
      const { data: creditData, error: creditErr } = await asAdmin.rpc("apply_store_credit_refund", {
        p_delivery_id: delivery_id, p_amount: amountEgp,
        p_idempotency_key: `admin-refund-credit-${intentId}`,
        p_notes: `Admin cancellation: ${reason}`,
      });
      // FPD-006: the RPC returns JSON; treat as refunded ONLY when success === true.
      // A transport error OR an error payload (duplicate/not-found/...) => review.
      const creditRes = creditData as { success?: boolean; error?: string } | null;
      const creditOk = !creditErr && creditRes?.success === true;
      const creditMsg = creditErr?.message ?? creditRes?.error ?? null;
      const finalStatus = creditOk ? "credited" : "requires_review";
      await asAdmin.rpc("admin_complete_cancel_refund", {
        p_delivery_id: delivery_id, p_intent_id: intentId,
        p_refund_status: finalStatus, p_error_message: creditMsg,
      });
      return json({
        status: creditOk ? "completed" : "requires_review",
        cancelled: true, refunded: creditOk, method: "store_credit", amount_egp: amountEgp,
        error: creditOk ? undefined : creditMsg,
      });
    }

    // ── Paymob card refund (once) ──────────────────────────────────────────────
    if (!c.paymob_transaction_id) {
      await asAdmin.rpc("admin_complete_cancel_refund", {
        p_delivery_id: delivery_id, p_intent_id: intentId,
        p_refund_status: "requires_review",
        p_error_message: "No Paymob transaction on record — manual refund required.",
      });
      return json({ status: "requires_review", cancelled: true, refunded: false,
        reason: "no_transaction_id" });
    }

    const secretKey = Deno.env.get("PAYMOB_SECRET_KEY")!;
    const refundRes = await fetch("https://accept.paymob.com/api/acceptance/void_refund/refund", {
      method: "POST",
      headers: { "Authorization": `Token ${secretKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ transaction_id: c.paymob_transaction_id, amount_cents: c.amount_cents }),
    });
    let refundBody: Record<string, unknown> | null = null;
    try { refundBody = await refundRes.json() as Record<string, unknown>; } catch { /* non-JSON */ }

    const outcome = mapPaymobRefundOutcome(refundRes.ok, refundRes.status, refundBody);
    await asAdmin.rpc("admin_complete_cancel_refund", {
      p_delivery_id: delivery_id, p_intent_id: intentId,
      p_refund_status: outcome,
      p_error_message: outcome === "refunded" ? null
        : String(refundBody?.detail ?? refundBody?.message ?? `HTTP ${refundRes.status}`),
    });

    return json({
      status: outcome === "refunded" ? "completed" : outcome,
      cancelled: true, refunded: outcome === "refunded",
      method: "card", amount_egp: amountEgp,
    });
  } catch (err) {
    console.error("[admin-cancel-refund] error:", err);
    return json({ error: err instanceof Error ? err.message : "Unknown error" }, 500);
  }
});
