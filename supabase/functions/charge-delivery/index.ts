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

    const { amount_egp, delivery_id } = await req.json() as {
      amount_egp: number;
      delivery_id?: string;
    };

    if (!amount_egp || amount_egp <= 0) return json({ error: "Invalid amount" }, 400);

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

    // Deduct store credit first
    const storeCredit = Number(storeProfile?.store_credit ?? 0);
    const creditUsed = Math.min(storeCredit, amount_egp);
    const chargeEgp = amount_egp - creditUsed;

    // If credit covers the full amount — no card charge needed
    if (chargeEgp <= 0) {
      await supabase.from("store_profiles")
        .update({ store_credit: storeCredit - creditUsed })
        .eq("user_id", user.id);

      const { data: intent } = await supabase.from("payment_intents").insert({
        user_id: user.id,
        delivery_id: delivery_id || null,
        intent_type: "delivery_payment",
        amount_cents: 0,
        status: "paid",
        credit_applied: creditUsed,
      }).select("id").single();

      return json({ success: true, transaction_id: null, intent_id: intent?.id, credit_used: creditUsed, charged: 0 });
    }

    // Deduct used credit from store balance
    if (creditUsed > 0) {
      await supabase.from("store_profiles")
        .update({ store_credit: storeCredit - creditUsed })
        .eq("user_id", user.id);
    }

    const chargeCents = Math.round(chargeEgp * 100);

    // Create a payment intent record
    const { data: intent, error: intentError } = await supabase
      .from("payment_intents")
      .insert({
        user_id: user.id,
        delivery_id: delivery_id || null,
        intent_type: "delivery_payment",
        amount_cents: chargeCents,
        status: "pending",
        credit_applied: creditUsed,
      })
      .select("id")
      .single();

    if (intentError || !intent) throw new Error("Failed to create payment intent");

    // Use Paymob Pay with saved token (recurring/silent charge)
    let paymentToken: string;
    try {
      paymentToken = await getPaymentToken(secretKey, integrationId, chargeCents, intent.id, {
        firstName, lastName, phone, email,
      });
    } catch (tokenErr: unknown) {
      const msg = tokenErr instanceof Error ? tokenErr.message : String(tokenErr);
      console.error("[charge-delivery] Failed to get payment token:", msg);
      await supabase.from("payment_intents").update({ status: "failed" }).eq("id", intent.id);
      if (creditUsed > 0) {
        await supabase.from("store_profiles").update({ store_credit: storeCredit }).eq("user_id", user.id);
      }
      return json({ error: `Payment setup failed: ${msg}` }, 402);
    }

    const paymobRes = await fetch("https://accept.paymob.com/api/acceptance/payments/pay", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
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

    const success = paymobData.success === true || paymobData.is_voided === false && paymobData.is_refunded === false && paymobData.is_captured === true;
    const transactionId = String(paymobData.id || "");

    if (!paymobRes.ok || !success) {
      const reason = String((paymobData as any)?.data?.message || paymobData.message || "Payment declined");
      await supabase.from("payment_intents").update({ status: "failed" }).eq("id", intent.id);
      // Restore credit if charge failed
      if (creditUsed > 0) {
        await supabase.from("store_profiles")
          .update({ store_credit: storeCredit })
          .eq("user_id", user.id);
      }
      return json({ error: reason }, 402);
    }

    // Mark intent as paid
    await supabase.from("payment_intents").update({
      status: "paid",
      paymob_order_id: transactionId,
    }).eq("id", intent.id);

    return json({ success: true, transaction_id: transactionId, intent_id: intent.id, credit_used: creditUsed, charged: chargeEgp });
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
