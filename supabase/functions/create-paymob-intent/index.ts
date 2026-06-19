import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: CORS });
    }
    const token = authHeader.replace("Bearer ", "");
    const { data: { user }, error: authError } = await supabase.auth.getUser(token);
    if (authError || !user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401, headers: CORS });
    }

    const body = await req.json();
    const { intent_type = "card_save", delivery_id, return_to, native = false } = body;

    // card_save: fixed 1 EGP (100 cents) — no client-supplied amount accepted.
    // delivery_payment: amount derived from the delivery row, never from client.
    let amount_cents: number;

    if (intent_type === "card_save") {
      amount_cents = 100;
    } else if (intent_type === "delivery_payment") {
      if (!delivery_id) {
        return new Response(JSON.stringify({ error: "delivery_id is required for delivery_payment" }), {
          status: 400, headers: CORS,
        });
      }

      // Verify delivery exists, belongs to this store, and is in the correct state.
      const { data: delivery, error: deliveryErr } = await supabase
        .from("deliveries")
        .select("id, store_user_id, status, payment_status, store_total_amount, payout_amount")
        .eq("id", delivery_id)
        .maybeSingle();

      if (deliveryErr || !delivery) {
        return new Response(JSON.stringify({ error: "Delivery not found" }), { status: 404, headers: CORS });
      }
      if (delivery.store_user_id !== user.id) {
        return new Response(JSON.stringify({ error: "Forbidden" }), { status: 403, headers: CORS });
      }
      if (delivery.status !== "pending") {
        return new Response(JSON.stringify({ error: "Delivery is not in pending state" }), {
          status: 409, headers: CORS,
        });
      }
      if (delivery.payment_status === "paid") {
        return new Response(JSON.stringify({ error: "Delivery has already been paid" }), {
          status: 409, headers: CORS,
        });
      }

      // Amount derived from trusted DB columns, not from client.
      // Canonical store_total_amount (Admin range price); legacy payout_amount fallback.
      // The 5 EGP platform fee is already INSIDE store_total — do NOT add it on top.
      // commission_amount is the Rider's internal fee — never charged to the store.
      const deliveryPrice = Number(delivery.store_total_amount ?? delivery.payout_amount ?? 0);
      if (deliveryPrice <= 0) {
        return new Response(JSON.stringify({ error: "Delivery has no charge amount set" }), {
          status: 400, headers: CORS,
        });
      }
      amount_cents = Math.round(deliveryPrice * 100);
    } else {
      return new Response(JSON.stringify({ error: "Invalid intent_type" }), { status: 400, headers: CORS });
    }

    // Fetch billing info from profile
    let firstName = "Customer", lastName = "User", phone = "01000000000";
    const email = user.email || "customer@tawseel.app";

    const [{ data: driverProfile }, { data: storeProfile }] = await Promise.all([
      supabase.from("driver_profiles").select("full_name, phone").eq("user_id", user.id).maybeSingle(),
      supabase.from("store_profiles").select("store_name, phone").eq("user_id", user.id).maybeSingle(),
    ]);

    if (driverProfile?.full_name) {
      const parts = (driverProfile.full_name as string).trim().split(" ");
      firstName = parts[0] || firstName;
      lastName = parts.slice(1).join(" ") || lastName;
      phone = (driverProfile.phone as string) || phone;
    } else if (storeProfile?.store_name) {
      const storeParts = (storeProfile.store_name as string).trim().split(" ");
      firstName = storeParts[0] || firstName;
      lastName = storeParts.slice(1).join(" ") || lastName;
      phone = (storeProfile.phone as string) || phone;
    }

    // Create intent row in DB first so we have an ID to pass as merchant_order_id
    const { data: intent, error: intentError } = await supabase
      .from("payment_intents")
      .insert({
        user_id: user.id,
        delivery_id: delivery_id || null,
        intent_type,
        amount_cents,
        status: "pending",
        return_to: return_to || null,
      })
      .select("id")
      .single();

    if (intentError || !intent) throw new Error("Failed to create payment intent in DB");

    const secretKey = Deno.env.get("PAYMOB_SECRET_KEY")!;
    const publicKey = Deno.env.get("PAYMOB_PUBLIC_KEY")!;
    const integrationId = parseInt(Deno.env.get("PAYMOB_INTEGRATION_ID")!, 10);
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;

    // Native SDK: the Paymob iOS/Android SDK detects transaction completion by
    // watching for the redirect to land on Paymob's own post_pay URL. It then fires
    // its delegate callbacks (transactionAccepted/Rejected/Pending). If we override
    // this with our own deep-link page, the SDK's webview can't resolve capacitor://
    // and the payment screen hangs forever. So for native we MUST use post_pay.
    // Web/browser flow keeps our deep-link redirect page to return into the app.
    const redirectionUrl = native
      ? "https://accept.paymob.com/api/acceptance/post_pay"
      : `${supabaseUrl}/functions/v1/paymob-redirect?intent_id=${intent.id}`;
    const notificationUrl = `${supabaseUrl}/functions/v1/paymob-webhook`;

    const paymobRes = await fetch("https://accept.paymob.com/v1/intention/", {
      method: "POST",
      headers: {
        "Authorization": `Token ${secretKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        amount: amount_cents,
        currency: "EGP",
        payment_methods: [integrationId],
        merchant_order_id: intent.id,
        billing_data: {
          first_name: firstName,
          last_name: lastName,
          phone_number: phone,
          email,
          street: "NA",
          city: "Cairo",
          country: "EG",
          state: "Cairo",
        },
        customer: { first_name: firstName, last_name: lastName, email },
        redirection_url: redirectionUrl,
        notification_url: notificationUrl,
        extras: { save_card: intent_type === "card_save", intent_id: intent.id, intent_type },
      }),
    });

    if (!paymobRes.ok) {
      const errBody = await paymobRes.text();
      console.error("Paymob API error:", errBody);
      await supabase.from("payment_intents").delete().eq("id", intent.id);
      throw new Error(`Paymob API error: ${paymobRes.status} ${errBody}`);
    }

    const paymobData = await paymobRes.json() as Record<string, unknown>;
    const clientSecret = paymobData.client_secret as string | undefined;

    if (!clientSecret) {
      await supabase.from("payment_intents").delete().eq("id", intent.id);
      throw new Error("No client_secret returned from Paymob");
    }

    // Store Paymob's NUMERIC order id — this is what appears in the transaction
    // webhook as obj.order.id and is the reliable key to match on.
    const paymentKeys = paymobData.payment_keys as Array<Record<string, unknown>> | undefined;
    const numericOrderId =
      paymobData.intention_order_id ||
      paymentKeys?.[0]?.order_id ||
      paymobData.id;
    if (numericOrderId) {
      await supabase
        .from("payment_intents")
        .update({ paymob_order_id: String(numericOrderId) })
        .eq("id", intent.id);
    }

    const checkoutUrl = `https://accept.paymob.com/unifiedcheckout/?publicKey=${publicKey}&clientSecret=${clientSecret}`;

    return new Response(
      JSON.stringify({
        intent_id: intent.id,
        checkout_url: checkoutUrl,
        client_secret: clientSecret,
        public_key: publicKey,
      }),
      { headers: { ...CORS, "Content-Type": "application/json" } },
    );
  } catch (err: unknown) {
    console.error("create-paymob-intent error:", err);
    const msg = err instanceof Error ? err.message : "Unknown error";
    return new Response(
      JSON.stringify({ error: msg }),
      { status: 500, headers: { ...CORS, "Content-Type": "application/json" } },
    );
  }
});
