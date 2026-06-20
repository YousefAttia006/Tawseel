/**
 * checkout-delivery — the single trusted Store checkout service.
 *
 * Flow: client sends the bound quote_id, delivery fields, and the ONE allowed
 * choice (use_credit). The server creates the delivery from the quote (trusted
 * store_total), decides the credit branch, and:
 *   - no_credit      : Paymob intention for the full store total
 *   - full_credit    : deduct credit + activate delivery atomically, no Paymob
 *   - partial_credit : deduct credit once + Paymob intention for the remainder
 *
 * Idempotency: one idempotency_key -> one checkout_attempts row -> one delivery.
 * Money movement uses existing idempotent RPCs (ledger unique keys prevent
 * double deduction / double compensation).
 *
 * The client never supplies store total, credit amount, card remainder, fee, or
 * rider earning. All are derived server-side.
 */
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { planCheckout } from "../_shared/checkout-logic.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Unauthorized" }, 401);
    const { data: { user }, error: authErr } =
      await supabase.auth.getUser(authHeader.replace("Bearer ", ""));
    if (authErr || !user) return json({ error: "Unauthorized" }, 401);

    const body = await req.json();
    const {
      quote_id, idempotency_key, use_credit = false, native = false,
      pickup_address, pickup_lat, pickup_lng,
      dropoff_address, dropoff_lat, dropoff_lng,
      customer_phone, dropoff_text, notes, cash_amount = 0, return_to,
    } = body ?? {};

    if (!quote_id || !idempotency_key) return json({ error: "quote_id and idempotency_key are required" }, 400);

    // ── Idempotent attempt claim ───────────────────────────────────────────────
    const { data: beginData, error: beginErr } = await supabase.rpc("begin_checkout", {
      p_idempotency_key: idempotency_key,
      p_store_user_id:   user.id,
      p_quote_id:        quote_id,
    });
    if (beginErr) return json({ error: "checkout_init_failed" }, 500);
    const attempt = beginData as {
      attempt_id: string; delivery_id: string | null; status: string; is_new: boolean;
      branch: string | null; store_total_amount: number | null; credit_applied: number;
      card_amount: number; payment_intent_id: string | null;
    };

    // Retry of an already-finished credit checkout → return the prior outcome.
    if (attempt.status === "paid_by_credit") {
      return json({ success: true, idempotent: true, method: "store_credit",
        delivery_id: attempt.delivery_id, credit_applied: attempt.credit_applied, card_amount: 0 });
    }

    // ── Create (or reuse) the delivery bound to the quote — serialized ────────
    // create_delivery_for_checkout uses FOR UPDATE on the checkout_attempts row
    // so concurrent requests with the same key each create exactly one delivery.
    const composedNotes = [
      customer_phone ? `Phone: ${customer_phone}` : null,
      dropoff_text ? `Dropoff: ${dropoff_text}` : null,
      notes || null,
    ].filter(Boolean).join(" | ") || null;

    const { data: createData, error: createErr } = await supabase.rpc(
      "create_delivery_for_checkout",
      {
        p_attempt_id:      attempt.attempt_id,
        p_store_user_id:   user.id,
        p_quote_id:        quote_id,
        p_pickup_address:  pickup_address,
        p_pickup_lat:      pickup_lat,
        p_pickup_lng:      pickup_lng,
        p_dropoff_address: dropoff_address,
        p_dropoff_lat:     dropoff_lat,
        p_dropoff_lng:     dropoff_lng,
        p_customer_phone:  customer_phone || null,
        p_notes:           composedNotes,
        p_cash_amount:     cash_amount || 0,
      },
    );
    if (createErr || !(createData as any)?.ok) {
      const reason = (createData as any)?.reason ?? createErr?.message ?? "delivery_create_failed";
      if (reason === "attempt_terminal") {
        return json({ error: "checkout_already_complete", status: (createData as any)?.status }, 409);
      }
      return json({ error: reason }, 409);
    }
    const createResult = createData as { ok: boolean; is_new: boolean; delivery_id: string; store_total: number };
    const deliveryId = createResult.delivery_id;
    const storeTotal = Number(createResult.store_total ?? 0);

    // Server-known available credit.
    const { data: storeProfile } = await supabase
      .from("store_profiles").select("store_credit").eq("user_id", user.id).maybeSingle();
    const availableCredit = Number(storeProfile?.store_credit ?? 0);

    let plan;
    try {
      plan = planCheckout({ storeTotal, availableCredit, useCredit: !!use_credit });
    } catch {
      return json({ error: "invalid_store_total" }, 400);
    }

    // ── Branch: full credit ────────────────────────────────────────────────────
    if (plan.branch === "full_credit") {
      const { data: spend, error: spendErr } = await supabase.rpc(
        "spend_store_credit_and_activate_delivery",
        { p_store_user_id: user.id, p_delivery_id: deliveryId, p_idempotency_key: `${idempotency_key}-credit` },
      );
      const r = spend as { error?: string } | null;
      if (spendErr || r?.error) return json({ error: r?.error || spendErr?.message || "credit_failed" }, 400);
      await supabase.rpc("finalize_checkout_attempt", {
        p_attempt_id: attempt.attempt_id, p_delivery_id: deliveryId, p_branch: "full_credit",
        p_store_total: storeTotal, p_credit_applied: plan.creditApplied, p_card_amount: 0,
        p_payment_intent: null, p_status: "paid_by_credit",
      });
      return json({ success: true, method: "store_credit", delivery_id: deliveryId,
        store_total: storeTotal, credit_applied: plan.creditApplied, card_amount: 0 });
    }

    // ── Card branch (no_credit full total, or partial remainder) ──────────────
    // FPD-005: atomically claim card-intent creation so one idempotency key yields
    // exactly one Paymob intention. Retries return the SAME stored intention.
    const methodLabel = plan.branch === "partial_credit" ? "credit_plus_card" : "card";
    const { data: claimData, error: claimErr } = await supabase.rpc("claim_checkout_card_intent", {
      p_attempt_id: attempt.attempt_id,
    });
    if (claimErr) return json({ error: "checkout_claim_failed" }, 500);
    const claim = claimData as {
      action: string; status?: string; delivery_id?: string; payment_intent_id?: string;
      branch?: string; store_total_amount?: number; credit_applied?: number; card_amount?: number;
      client_secret?: string; checkout_url?: string; public_key?: string;
    };

    if (claim.action === "return_existing") {
      // Same key already has a live intention — return it unchanged (no 2nd intent).
      return json({
        success: true, idempotent: true,
        method: claim.branch === "partial_credit" ? "credit_plus_card" : "card",
        delivery_id: claim.delivery_id, store_total: claim.store_total_amount,
        credit_applied: claim.credit_applied, card_amount: claim.card_amount,
        intent_id: claim.payment_intent_id, checkout_url: claim.checkout_url,
        client_secret: claim.client_secret, public_key: claim.public_key,
      });
    }
    if (claim.action === "terminal") {
      return json({ error: "checkout_already_finalized", status: claim.status,
        delivery_id: claim.delivery_id }, 409);
    }
    if (claim.action === "in_progress") {
      // Another concurrent request is creating the intention — retry shortly.
      return json({ error: "checkout_in_progress", retry: true }, 409);
    }
    if (claim.action !== "create") {
      return json({ error: "checkout_claim_unexpected", action: claim.action }, 500);
    }

    // We hold the claim (status = creating_intent). Deduct partial credit once.
    if (plan.branch === "partial_credit") {
      const { data: ded, error: dedErr } = await supabase.rpc("deduct_store_credit_for_card_charge", {
        p_user_id: user.id, p_amount: plan.creditApplied,
        p_delivery_id: deliveryId, p_idempotency_key: `${idempotency_key}-credit`,
      });
      const dr = ded as { error?: string } | null;
      if (dedErr || dr?.error) {
        await supabase.rpc("release_checkout_card_intent", {
          p_attempt_id: attempt.attempt_id, p_status: "started",
        });
        return json({ error: dr?.error || dedErr?.message || "credit_deduct_failed" }, 400);
      }
    }

    const cardAmountCents = Math.round(plan.cardAmount * 100);
    let intent;
    try {
      intent = await createPaymobIntention(supabase, {
        userId: user.id, deliveryId, amountCents: cardAmountCents, native, returnTo: return_to,
      });
    } catch (e) {
      // Intention creation failed. Compensate partial credit once (idempotent) and
      // mark the attempt compensated; no-credit attempts release back to 'started'.
      if (plan.branch === "partial_credit") {
        const { data: refund } = await supabase.rpc("apply_store_credit_refund", {
          p_delivery_id: deliveryId, p_amount: plan.creditApplied,
          p_idempotency_key: `${idempotency_key}-compensate`,
          p_notes: "Checkout: Paymob setup failed — credit returned",
        });
        // FPD-006: only treat refund as done when success === true; else flag review.
        const refundOk = (refund as { success?: boolean } | null)?.success === true;
        await supabase.rpc("release_checkout_card_intent", {
          p_attempt_id: attempt.attempt_id,
          p_status: refundOk ? "compensated" : "requires_review",
        });
      } else {
        await supabase.rpc("release_checkout_card_intent", {
          p_attempt_id: attempt.attempt_id, p_status: "started",
        });
      }
      return json({ error: `payment_setup_failed: ${(e as Error).message}` }, 402);
    }

    // Persist the issued intention and move to card_pending (idempotent retry source).
    await supabase.rpc("record_checkout_card_intent", {
      p_attempt_id: attempt.attempt_id, p_delivery_id: deliveryId, p_branch: plan.branch,
      p_store_total: storeTotal, p_credit_applied: plan.creditApplied, p_card_amount: plan.cardAmount,
      p_payment_intent: intent.intentId,
      p_client_secret: intent.clientSecret, p_checkout_url: intent.checkoutUrl,
      p_public_key: intent.publicKey,
    });

    // Webhook (process_paymob_payment) activates the delivery on card success.
    return json({
      success: true, method: methodLabel,
      delivery_id: deliveryId, store_total: storeTotal,
      credit_applied: plan.creditApplied, card_amount: plan.cardAmount,
      intent_id: intent.intentId, checkout_url: intent.checkoutUrl,
      client_secret: intent.clientSecret, public_key: intent.publicKey,
    });
  } catch (err) {
    console.error("[checkout-delivery] error:", err);
    return json({ error: err instanceof Error ? err.message : "Unknown error" }, 500);
  }
});

/** Creates a payment_intents row + Paymob intention for an EXACT server-derived amount. */
async function createPaymobIntention(
  supabase: ReturnType<typeof createClient>,
  opts: { userId: string; deliveryId: string; amountCents: number; native: boolean; returnTo?: string },
) {
  const { data: intent, error } = await supabase.from("payment_intents").insert({
    user_id: opts.userId, delivery_id: opts.deliveryId,
    intent_type: "delivery_payment", amount_cents: opts.amountCents,
    status: "pending", return_to: opts.returnTo || null,
  }).select("id").single();
  if (error || !intent) throw new Error("intent_row_failed");

  const secretKey = Deno.env.get("PAYMOB_SECRET_KEY")!;
  const publicKey = Deno.env.get("PAYMOB_PUBLIC_KEY")!;
  const integrationId = parseInt(Deno.env.get("PAYMOB_INTEGRATION_ID") ?? "0", 10);
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;

  const { data: sp } = await supabase.from("store_profiles")
    .select("store_name, phone").eq("user_id", opts.userId).maybeSingle();
  const parts = String(sp?.store_name ?? "Store").trim().split(" ");

  const res = await fetch("https://accept.paymob.com/v1/intention/", {
    method: "POST",
    headers: { "Authorization": `Token ${secretKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      amount: opts.amountCents, currency: "EGP", payment_methods: [integrationId],
      merchant_order_id: intent.id,
      billing_data: {
        first_name: parts[0] || "Store", last_name: parts.slice(1).join(" ") || "User",
        phone_number: sp?.phone || "01000000000", email: "store@tawseel.app",
        street: "NA", city: "Cairo", country: "EG", state: "Cairo",
      },
      redirection_url: opts.native
        ? "https://accept.paymob.com/api/acceptance/post_pay"
        : `${supabaseUrl}/functions/v1/paymob-redirect?intent_id=${intent.id}`,
      notification_url: `${supabaseUrl}/functions/v1/paymob-webhook`,
      extras: { intent_id: intent.id, intent_type: "delivery_payment" },
    }),
  });
  if (!res.ok) { await supabase.from("payment_intents").delete().eq("id", intent.id); throw new Error(`paymob_${res.status}`); }
  const pd = await res.json() as Record<string, unknown>;
  const clientSecret = pd.client_secret as string | undefined;
  if (!clientSecret) { await supabase.from("payment_intents").delete().eq("id", intent.id); throw new Error("no_client_secret"); }

  const keys = pd.payment_keys as Array<Record<string, unknown>> | undefined;
  const numericOrderId = pd.intention_order_id || keys?.[0]?.order_id || pd.id;
  if (numericOrderId) {
    await supabase.from("payment_intents").update({ paymob_order_id: String(numericOrderId) }).eq("id", intent.id);
  }
  return {
    intentId: intent.id as string,
    checkoutUrl: `https://accept.paymob.com/unifiedcheckout/?publicKey=${publicKey}&clientSecret=${clientSecret}`,
    clientSecret, publicKey,
  };
}
