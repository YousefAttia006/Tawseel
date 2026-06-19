// ⚠️ DEPRECATED — DO NOT WIRE TO ACTIVE UI.
// Superseded by `checkout-delivery`, the single trusted Store checkout path
// (no/full/partial store credit + idempotent attempts). This function has no
// active caller and is retained only for reference/rollback. New work must use
// checkout-delivery (supabase/functions/checkout-delivery/index.ts).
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

    // Auth
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) return json({ error: "Unauthorized" }, 401);
    const { data: { user }, error: authError } = await supabase.auth.getUser(
      authHeader.replace("Bearer ", ""),
    );
    if (authError || !user) return json({ error: "Unauthorized" }, 401);

    const { delivery_id, idempotency_key } = await req.json() as {
      delivery_id: string;
      idempotency_key?: string;
    };

    if (!delivery_id) return json({ error: "delivery_id is required" }, 400);
    if (!idempotency_key) return json({ error: "idempotency_key is required" }, 400);

    // Verify delivery exists, belongs to this store, and is in the correct state.
    // Amount = payout_amount = store_total_amount (set by trigger from quote snapshot).
    // commission_amount is Rider's fee — do NOT add it to the Store charge.
    const { data: delivery, error: deliveryErr } = await supabase
      .from("deliveries")
      .select("id, store_user_id, status, payment_status, payout_amount")
      .eq("id", delivery_id)
      .maybeSingle();

    if (deliveryErr || !delivery) return json({ error: "Delivery not found" }, 404);
    if (delivery.store_user_id !== user.id) return json({ error: "Forbidden" }, 403);
    if (delivery.status !== "pending") {
      return json({ error: "Delivery is not in pending state" }, 409);
    }
    if (delivery.payment_status === "paid") {
      return json({ error: "Delivery has already been paid" }, 409);
    }

    // store_total_amount = payout_amount (set by trigger). commission_amount is rider's
    // internal fee — never charged to the store.
    const amount_egp = Number(delivery.payout_amount ?? 0);
    if (amount_egp <= 0) return json({ error: "Delivery has no charge amount set" }, 400);

    // Get the store's default saved card token
    const { data: card, error: cardError } = await supabase
      .from("payment_cards")
      .select("paymob_token, masked_pan")
      .eq("user_id", user.id)
      .eq("is_default", true)
      .maybeSingle();

    if (cardError || !card?.paymob_token) {
      return json({ error: "No saved card found. Please add a payment card first." }, 400);
    }

    const secretKey = Deno.env.get("PAYMOB_SECRET_KEY");
    const integrationId = parseInt(Deno.env.get("PAYMOB_INTEGRATION_ID") ?? "0", 10);
    if (!secretKey || !integrationId) {
      console.error("[charge-delivery] Missing PAYMOB_SECRET_KEY or PAYMOB_INTEGRATION_ID env vars");
      return json({ error: "Payment gateway not configured" }, 500);
    }

    // Get billing info + store credit
    const email = user.email || "store@tawseel.app";
    let firstName = "Store", lastName = "User", phone = "01000000000";
    const { data: storeProfile } = await supabase
      .from("store_profiles")
      .select("store_name, phone, store_credit")
      .eq("user_id", user.id)
      .maybeSingle();
    if (storeProfile?.store_name) {
      const parts = (storeProfile.store_name as string).trim().split(" ");
      firstName = parts[0] || firstName;
      lastName = parts.slice(1).join(" ") || lastName;
    }
    if (storeProfile?.phone) phone = storeProfile.phone as string;

    const storeCredit = Number(storeProfile?.store_credit ?? 0);
    const creditUsed = Math.min(storeCredit, amount_egp);
    const chargeEgp = amount_egp - creditUsed;

    // ── Claim idempotent payment attempt ────────────────────────────────────
    // Returns existing attempt if this key was already processed (safe retry).
    const { data: attemptData, error: attemptErr } = await supabase.rpc(
      "claim_payment_attempt",
      {
        p_idempotency_key:   idempotency_key,
        p_store_user_id:     user.id,
        p_delivery_id:       delivery_id,
        p_total_amount_egp:  amount_egp,
        p_credit_deduct_egp: creditUsed,
      },
    );
    if (attemptErr) {
      console.error("[charge-delivery] claim_payment_attempt failed:", attemptErr);
      return json({ error: "Failed to claim payment attempt. Please try again." }, 500);
    }

    const attempt = attemptData as {
      attempt_id: string;
      credit_status: string;
      card_status: string;
      credit_deducted_egp: number;
      card_amount_egp: number;
      payment_intent_id: string | null;
    };

    // Idempotency: if already fully paid, return success
    if (attempt.card_status === "paid") {
      return json({ success: true, credit_used: attempt.credit_deducted_egp, charged: attempt.card_amount_egp, idempotent: true });
    }

    // If credit covers the full amount, delegate to the atomic credit function.
    if (chargeEgp <= 0 || attempt.card_status === "not_needed") {
      const { data: creditResult, error: creditErr } = await supabase.rpc(
        "spend_store_credit_and_activate_delivery",
        {
          p_store_user_id:   user.id,
          p_delivery_id:     delivery_id,
          p_idempotency_key: idempotency_key,
        },
      );
      if (creditErr) return json({ error: "Payment failed: " + creditErr.message }, 500);
      const r = creditResult as { error?: string; success?: boolean };
      if (r?.error) return json({ error: r.error }, 400);
      return json({ success: true, transaction_id: null, intent_id: null, credit_used: creditUsed, charged: 0 });
    }

    // Partial or no credit — deduct credit portion if not already done
    if (creditUsed > 0 && attempt.credit_status !== "deducted" && attempt.credit_status !== "compensated") {
      const { data: deductResult, error: deductErr } = await supabase.rpc(
        "deduct_store_credit_for_card_charge",
        {
          p_user_id:         user.id,
          p_amount:          creditUsed,
          p_delivery_id:     delivery_id,
          p_idempotency_key: `${idempotency_key}-credit`,
        },
      );
      if (deductErr) return json({ error: "Failed to apply store credit: " + deductErr.message }, 500);
      const dr = deductResult as { error?: string; success?: boolean };
      if (dr?.error) return json({ error: dr.error }, 400);
    }

    const chargeCents = Math.round(chargeEgp * 100);

    // Reuse existing intent if this key was already attempted
    let intentId = attempt.payment_intent_id;
    if (!intentId) {
      const { data: intent, error: intentError } = await supabase
        .from("payment_intents")
        .insert({
          user_id:        user.id,
          delivery_id:    delivery_id || null,
          intent_type:    "delivery_payment",
          amount_cents:   chargeCents,
          status:         "pending",
          credit_applied: creditUsed,
        })
        .select("id")
        .single();

      if (intentError || !intent) {
        // Credit was deducted but intent creation failed — compensate idempotently
        if (creditUsed > 0) {
          await supabase.rpc("compensate_payment_attempt_credit", { p_attempt_id: attempt.attempt_id });
        }
        throw new Error("Failed to create payment intent");
      }
      intentId = intent.id as string;
      // Link intent to attempt
      await supabase.from("payment_attempts")
        .update({ payment_intent_id: intentId, card_status: "initiated", updated_at: new Date().toISOString() })
        .eq("id", attempt.attempt_id);
    }

    // Use Paymob Pay with saved token (recurring/silent charge)
    let paymentToken: string;
    try {
      paymentToken = await getPaymentToken(secretKey, integrationId, chargeCents, intentId, {
        firstName, lastName, phone, email,
      });
    } catch (tokenErr: unknown) {
      const msg = tokenErr instanceof Error ? tokenErr.message : String(tokenErr);
      console.error("[charge-delivery] Failed to get payment token:", msg);
      await supabase.from("payment_intents").update({ status: "failed" }).eq("id", intentId);
      // Idempotent credit compensation via atomic RPC (safe to retry)
      if (creditUsed > 0) {
        await supabase.rpc("compensate_payment_attempt_credit", { p_attempt_id: attempt.attempt_id });
      }
      return json({ error: `Payment setup failed: ${msg}` }, 402);
    }

    const paymobRes = await fetch("https://accept.paymob.com/api/acceptance/payments/pay", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        source: {
          identifier: card.paymob_token,
          subtype: "TOKEN",
        },
        payment_token: paymentToken,
      }),
    });

    const paymobData = await paymobRes.json() as Record<string, unknown>;
    console.log("[charge-delivery] Paymob pay response:", JSON.stringify(paymobData));

    // Only accept success === true. Do not infer success from is_captured alone.
    const success = paymobData.success === true;
    const transactionId = String(paymobData.id || "");

    if (!paymobRes.ok || !success) {
      const reason = String((paymobData as Record<string, unknown>)?.data?.message || paymobData.message || "Payment declined");
      await supabase.from("payment_intents").update({ status: "failed" }).eq("id", intentId);
      // Idempotent credit compensation — safe to retry; never double-compensates
      if (creditUsed > 0) {
        await supabase.rpc("compensate_payment_attempt_credit", { p_attempt_id: attempt.attempt_id });
      }
      return json({ error: reason }, 402);
    }

    // Mark intent as paid and activate delivery
    await supabase.from("payment_intents").update({
      status: "paid",
      paymob_order_id: transactionId,
    }).eq("id", intentId);

    await supabase
      .from("deliveries")
      .update({ status: "finding_driver", payment_status: "paid" })
      .eq("id", delivery_id)
      .eq("status", "pending");

    // Mark attempt completed
    await supabase.from("payment_attempts")
      .update({ card_status: "paid", updated_at: new Date().toISOString() })
      .eq("id", attempt.attempt_id);

    return json({ success: true, transaction_id: transactionId, intent_id: intentId, credit_used: creditUsed, charged: chargeEgp });
  } catch (err: unknown) {
    console.error("[charge-delivery] error:", err);
    return json({ error: err instanceof Error ? err.message : "Unknown error" }, 500);
  }
});

async function getPaymentToken(
  secretKey: string,
  integrationId: number,
  amountCents: number,
  orderId: string,
  billing: { firstName: string; lastName: string; phone: string; email: string },
): Promise<string> {
  // Step 1: Auth token
  const authRes = await fetch("https://accept.paymob.com/api/auth/tokens", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: secretKey }),
  });
  const authData = await authRes.json() as { token?: string; detail?: string };
  console.log("[charge-delivery] Paymob auth status:", authRes.status, "has_token:", !!authData.token);
  if (!authData.token) throw new Error(`Paymob auth failed: ${authData.detail || authRes.status}`);
  const authToken = authData.token;

  // Step 2: Create order
  const orderRes = await fetch("https://accept.paymob.com/api/ecommerce/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${authToken}` },
    body: JSON.stringify({
      auth_token: authToken,
      delivery_needed: false,
      amount_cents: amountCents,
      currency: "EGP",
      merchant_order_id: orderId,
      items: [],
    }),
  });
  const orderData = await orderRes.json() as { id?: number; detail?: string };
  console.log("[charge-delivery] Paymob order status:", orderRes.status, "order_id:", orderData.id);
  if (!orderData.id) throw new Error(`Paymob order failed: ${orderData.detail || orderRes.status}`);

  // Step 3: Payment key
  const pkRes = await fetch("https://accept.paymob.com/api/acceptance/payment_keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      auth_token: authToken,
      amount_cents: amountCents,
      expiration: 3600,
      order_id: orderData.id,
      billing_data: {
        first_name: billing.firstName,
        last_name: billing.lastName,
        phone_number: billing.phone,
        email: billing.email,
        street: "NA",
        city: "Cairo",
        country: "EG",
        state: "Cairo",
        apartment: "NA",
        floor: "NA",
        building: "NA",
        shipping_method: "NA",
        postal_code: "NA",
      },
      currency: "EGP",
      integration_id: integrationId,
    }),
  });
  const pkData = await pkRes.json() as { token?: string; detail?: string };
  console.log("[charge-delivery] Paymob payment_key status:", pkRes.status, "has_token:", !!pkData.token);
  if (!pkData.token) throw new Error(`Paymob payment key failed: ${pkData.detail || pkRes.status}`);
  return pkData.token;
}
