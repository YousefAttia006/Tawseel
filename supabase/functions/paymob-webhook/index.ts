import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

async function hmacSha512(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret),
    { name: "HMAC", hash: "SHA-512" },
    false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Paymob's canonical HMAC field lists — order is fixed and must not change
const TRANSACTION_HMAC_FIELDS = [
  "amount_cents", "created_at", "currency", "error_occured",
  "has_parent_transaction", "id", "integration_id", "is_3d_secure",
  "is_auth", "is_capture", "is_refunded", "is_standalone_payment",
  "is_voided", "order.id", "owner", "pending",
  "source_data.pan", "source_data.sub_type", "source_data.type", "success",
];

const TOKEN_HMAC_FIELDS = [
  "card_subtype", "created_at", "email", "id",
  "masked_pan", "merchant_id", "order_id", "token",
];

function buildCanonical(obj: Record<string, unknown>, fields: string[]): string {
  return fields.map((field) => {
    if (field.includes(".")) {
      const [parent, child] = field.split(".");
      const p = obj[parent] as Record<string, unknown> | null | undefined;
      return String(p?.[child] ?? "");
    }
    return String(obj[field] ?? "");
  }).join("");
}

async function saveCard(
  supabase: ReturnType<typeof createClient>,
  userId: string,
  token: string,
  maskedPan: string | null,
  cardType: string | null,
) {
  await supabase.from("payment_cards").update({ is_default: false }).eq("user_id", userId);
  await supabase.from("payment_cards").insert({
    user_id: userId,
    paymob_token: token,
    masked_pan: maskedPan,
    card_type: cardType,
    is_default: true,
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 200 });

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  try {
    const payload = await req.json() as Record<string, unknown>;
    const hmacSecret = Deno.env.get("PAYMOB_HMAC")!;
    const receivedHmac = new URL(req.url).searchParams.get("hmac") || String(payload.hmac || "");
    const callbackType = String(payload.type || "");
    const obj = payload.obj as Record<string, unknown> | undefined;

    if (!obj) return new Response("OK", { status: 200 });

    // ── TOKEN callback: Paymob delivers the saved-card token separately ──
    if (callbackType === "TOKEN") {
      const canonical = buildCanonical(obj, TOKEN_HMAC_FIELDS);
      const computedHmac = await hmacSha512(hmacSecret, canonical);
      if (!timingSafeEqual(computedHmac, receivedHmac)) {
        console.warn("TOKEN HMAC mismatch — rejecting webhook");
        return new Response("Forbidden", { status: 403 });
      }

      const token = String(obj.token || "");
      const maskedPan = String(obj.masked_pan || "");
      const cardType = String(obj.card_subtype || "");
      const orderId = String(obj.order_id || "");
      const email = String(obj.email || "").trim().toLowerCase();

      if (!token) return new Response("OK", { status: 200 });

      let userId: string | null = null;
      let intentId: string | null = null;

      if (orderId) {
        const { data: intent } = await supabase
          .from("payment_intents")
          .select("id, user_id")
          .eq("paymob_order_id", orderId)
          .maybeSingle();
        if (intent) { userId = intent.user_id as string; intentId = intent.id as string; }
      }

      if (!userId && email) {
        const { data: foundId } = await supabase.rpc("get_user_id_by_email", { _email: email });
        if (foundId) {
          userId = foundId as string;
          const { data: intent } = await supabase
            .from("payment_intents")
            .select("id")
            .eq("user_id", userId)
            .eq("intent_type", "card_save")
            .in("status", ["pending"])
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          if (intent) intentId = intent.id as string;
        }
      }

      if (!userId) {
        console.warn("TOKEN callback: could not resolve user (order_id:", orderId, "email:", email, ")");
        return new Response("OK", { status: 200 });
      }

      await saveCard(supabase, userId, token, maskedPan || null, cardType || null);
      if (intentId) {
        const { data: intentRow } = await supabase
          .from("payment_intents")
          .select("intent_type, status")
          .eq("id", intentId)
          .maybeSingle();
        if (intentRow?.intent_type === "card_save") {
          await supabase.from("payment_intents").update({ status: "card_saved" }).eq("id", intentId);
        }
      }
      return new Response("OK", { status: 200 });
    }

    // ── TRANSACTION callback ──
    const canonical = buildCanonical(obj, TRANSACTION_HMAC_FIELDS);
    const computedHmac = await hmacSha512(hmacSecret, canonical);
    if (!timingSafeEqual(computedHmac, receivedHmac)) {
      console.warn("TRANSACTION HMAC mismatch — rejecting webhook");
      return new Response("Forbidden", { status: 403 });
    }

    const success = obj.success === true || obj.success === "true";
    const transactionId = String(obj.id || "");
    const order = obj.order as Record<string, unknown> | undefined;
    const merchantOrderId = String(order?.merchant_order_id || "");
    const paymobNumericOrderId = String(order?.id || "");

    let intent: Record<string, unknown> | null = null;

    if (paymobNumericOrderId) {
      const { data } = await supabase
        .from("payment_intents")
        .select("*")
        .eq("paymob_order_id", paymobNumericOrderId)
        .maybeSingle();
      if (data) intent = data;
    }

    if (!intent && merchantOrderId) {
      const { data } = await supabase
        .from("payment_intents")
        .select("*")
        .eq("id", merchantOrderId)
        .maybeSingle();
      if (data) intent = data;
    }

    if (!intent) {
      console.warn(
        "No intent found. paymob_order_id:", paymobNumericOrderId,
        "merchant_order_id:", merchantOrderId,
      );
      return new Response("OK", { status: 200 });
    }

    // Idempotency: if intent is already in a terminal state, do nothing.
    const currentStatus = String(intent.status || "");
    if (currentStatus === "paid" || currentStatus === "card_saved" || currentStatus === "failed") {
      console.warn("Webhook for already-terminal intent", intent.id, "status:", currentStatus, "— ignoring");
      return new Response("OK", { status: 200 });
    }

    // Amount + currency validation — block if webhook doesn't match stored intent
    const webhookAmountCents = Number(obj.amount_cents ?? 0);
    const webhookCurrency = String(obj.currency || "").toUpperCase();
    const storedAmountCents = Number(intent.amount_cents ?? 0);
    const storedCurrency = String(intent.currency || "EGP").toUpperCase();

    if (
      intent.intent_type === "delivery_payment" &&
      (webhookAmountCents !== storedAmountCents || webhookCurrency !== storedCurrency)
    ) {
      console.error(
        "Webhook amount/currency mismatch. Intent:", intent.id,
        "expected:", storedAmountCents, storedCurrency,
        "received:", webhookAmountCents, webhookCurrency,
      );
      // Return 200 to Paymob (don't retry), but do not process payment
      return new Response("OK", { status: 200 });
    }

    if (paymobNumericOrderId && intent.paymob_order_id !== paymobNumericOrderId) {
      await supabase
        .from("payment_intents")
        .update({ paymob_order_id: paymobNumericOrderId })
        .eq("id", intent.id);
    }

    if (!success) {
      await supabase
        .from("payment_intents")
        .update({ status: "failed", paymob_transaction_id: transactionId })
        .eq("id", intent.id);
      return new Response("OK", { status: 200 });
    }

    const sourceData = obj.source_data as Record<string, unknown> | undefined;
    const tokenData = (sourceData?.token_data ?? {}) as Record<string, unknown>;
    const cardToken = String(
      sourceData?.token ||
      sourceData?.card_token ||
      tokenData?.token ||
      ""
    );
    const pan = String(sourceData?.pan || "");
    const cardType = String(sourceData?.sub_type || sourceData?.type || "");

    if (intent.intent_type === "card_save") {
      if (cardToken) {
        await saveCard(supabase, intent.user_id as string, cardToken, pan ? `XXXX-${pan}` : null, cardType || null);
        await supabase
          .from("payment_intents")
          .update({ status: "card_saved", paymob_transaction_id: transactionId })
          .eq("id", intent.id);
      } else {
        const { data: existingCard } = await supabase
          .from("payment_cards")
          .select("id")
          .eq("user_id", intent.user_id as string)
          .eq("is_default", true)
          .maybeSingle();
        if (existingCard) {
          await supabase
            .from("payment_intents")
            .update({ status: "card_saved", paymob_transaction_id: transactionId })
            .eq("id", intent.id);
        } else {
          await supabase
            .from("payment_intents")
            .update({ paymob_transaction_id: transactionId })
            .eq("id", intent.id);
          console.warn("card_save transaction OK but no token yet — waiting for TOKEN callback");
        }
      }
    } else {
      // delivery_payment — mark intent paid
      await supabase
        .from("payment_intents")
        .update({ status: "paid", paymob_transaction_id: transactionId })
        .eq("id", intent.id);

      // Activate the delivery only if it is still in the expected state.
      // Guards against late or duplicate webhooks reopening a cancelled/delivered order.
      if (intent.delivery_id) {
        const { data: delivery } = await supabase
          .from("deliveries")
          .select("status, payment_status")
          .eq("id", intent.delivery_id as string)
          .maybeSingle();

        if (delivery && delivery.status === "pending" && delivery.payment_status !== "paid") {
          await supabase
            .from("deliveries")
            .update({ status: "finding_driver", payment_status: "paid" })
            .eq("id", intent.delivery_id as string);

          await supabase.from("order_status_history").insert({
            delivery_id: intent.delivery_id,
            status: "finding_driver",
            changed_by: intent.user_id,
          });
        } else {
          console.warn(
            "Webhook: delivery", intent.delivery_id,
            "is in status", delivery?.status,
            "payment_status", delivery?.payment_status,
            "— skipping status transition",
          );
        }
      }
    }

    return new Response("OK", { status: 200 });
  } catch (err) {
    console.error("paymob-webhook error:", err);
    return new Response("Error", { status: 500 });
  }
});
