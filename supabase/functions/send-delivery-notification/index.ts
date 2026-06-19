/**
 * send-delivery-notification — authorized delivery event notifications.
 *
 * Called by Store/Rider clients when a delivery status changes.
 * Authorization: authenticated delivery participant (store or driver) OR service_role.
 * Templates are server-owned — callers cannot supply arbitrary title/body.
 * Recipient is derived from the delivery row — callers cannot choose arbitrary targets.
 */

import { createClient } from "jsr:@supabase/supabase-js@2";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

// Server-owned notification templates. Clients cannot override these.
const STORE_TEMPLATES: Record<string, { en_title: string; en_body: string; ar_title: string; ar_body: string }> = {
  driver_found:       { en_title: "Driver Found",       en_body: "A driver accepted your delivery.",          ar_title: "تم العثور على مندوب", ar_body: "قبل مندوب طلبك." },
  driver_arriving:    { en_title: "Driver On The Way",  en_body: "Driver is heading to your store.",          ar_title: "المندوب في الطريق",   ar_body: "المندوب في طريقه إلى متجرك." },
  driver_arrived:     { en_title: "Driver Arrived",     en_body: "Driver has arrived at your store.",         ar_title: "وصل المندوب",         ar_body: "وصل المندوب إلى متجرك." },
  order_picked_up:    { en_title: "Order Picked Up",    en_body: "Order is now on the way to customer.",      ar_title: "تم استلام الطلب",     ar_body: "الطلب في طريقه إلى العميل الآن." },
  order_delivered:    { en_title: "Order Delivered",    en_body: "The order has been delivered.",             ar_title: "تم تسليم الطلب",     ar_body: "تم تسليم الطلب بنجاح." },
  order_cancelled:    { en_title: "Order Cancelled",    en_body: "The delivery has been cancelled.",          ar_title: "تم إلغاء الطلب",     ar_body: "تم إلغاء الطلب." },
};

const DRIVER_TEMPLATES: Record<string, { en_title: string; en_body: string; ar_title: string; ar_body: string }> = {
  new_request:        { en_title: "New Delivery Request", en_body: "You have a new delivery request.",       ar_title: "طلب توصيل جديد",     ar_body: "لديك طلب توصيل جديد." },
  assigned:           { en_title: "Request Assigned",     en_body: "You have been assigned to an order.",    ar_title: "تم تعيينك للطلب",    ar_body: "تم تعيينك لطلب جديد." },
  order_cancelled:    { en_title: "Order Cancelled",      en_body: "The delivery has been cancelled.",       ar_title: "تم إلغاء الطلب",     ar_body: "تم إلغاء الطلب." },
  earnings_updated:   { en_title: "Earnings Updated",     en_body: "Your delivery earnings have been added.", ar_title: "تم تحديث الأرباح",  ar_body: "تمت إضافة أرباح توصيلتك." },
};

// Actor-event authorization matrix.
// Defines which (actor_role, recipient, event) tuples are permitted for non-service-role callers.
// service_role callers (internal backend) bypass this matrix — they may send any event.
//
// Actor roles: 'store' | 'driver'
// Events not listed here for a given actor are forbidden — prevents Riders from faking
// earnings_updated or Stores from sending Rider assignment events.
const ALLOWED_ACTOR_EVENTS: Record<string, Array<{ recipient: string; event: string }>> = {
  // Store callers may only notify the Driver about cancellations they initiate.
  store: [
    { recipient: "driver", event: "order_cancelled" },
  ],
  // Rider callers may notify the Store about lifecycle events they own.
  driver: [
    { recipient: "store", event: "driver_found" },
    { recipient: "store", event: "driver_arriving" },
    { recipient: "store", event: "driver_arrived" },
    { recipient: "store", event: "order_picked_up" },
    { recipient: "store", event: "order_delivered" },
    { recipient: "store", event: "order_cancelled" },
    { recipient: "driver", event: "order_cancelled" },  // self-cancel
  ],
};

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  // Authorization
  const authHeader = req.headers.get("Authorization") || "";
  const token = authHeader.replace("Bearer ", "");
  const isServiceRole = token === SUPABASE_SERVICE_ROLE_KEY;

  let callerId: string | null = null;
  if (!isServiceRole) {
    const { data: { user }, error } = await supabase.auth.getUser(token);
    if (error || !user) {
      return new Response(JSON.stringify({ error: "Unauthorized" }), {
        status: 401, headers: { ...CORS, "Content-Type": "application/json" },
      });
    }
    callerId = user.id;
  }

  try {
    const { delivery_id, event, recipient } = await req.json() as {
      delivery_id: string;
      event: string;
      // 'store' = notify the store user, 'driver' = notify the driver user
      recipient: "store" | "driver";
    };

    if (!delivery_id || !event || !recipient) {
      return new Response(JSON.stringify({ error: "delivery_id, event, and recipient are required" }), {
        status: 400, headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    // Load delivery to derive recipient user_id and verify caller is a participant
    const { data: delivery } = await supabase
      .from("deliveries")
      .select("id, store_user_id, driver_user_id, status")
      .eq("id", delivery_id)
      .maybeSingle();

    if (!delivery) {
      return new Response(JSON.stringify({ error: "Delivery not found" }), {
        status: 404, headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    // Verify caller is a participant in this delivery (or service role)
    if (!isServiceRole && callerId !== delivery.store_user_id && callerId !== delivery.driver_user_id) {
      return new Response(JSON.stringify({ error: "Forbidden" }), {
        status: 403, headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    // Actor-event authorization matrix (non-service-role callers only).
    // Determines what role the caller has in this delivery, then enforces which
    // (recipient, event) pairs that role is allowed to trigger.
    // service_role bypass: backend calls (complete_delivery_atomic, admin flows) send any event.
    if (!isServiceRole && callerId) {
      const actorRole = callerId === delivery.store_user_id ? "store"
                      : callerId === delivery.driver_user_id ? "driver"
                      : null;
      if (!actorRole) {
        return new Response(JSON.stringify({ error: "Forbidden" }), {
          status: 403, headers: { ...CORS, "Content-Type": "application/json" },
        });
      }
      const allowed = ALLOWED_ACTOR_EVENTS[actorRole] ?? [];
      const permitted = allowed.some((rule) => rule.recipient === recipient && rule.event === event);
      if (!permitted) {
        return new Response(JSON.stringify({
          error: `Actor role '${actorRole}' is not permitted to send event '${event}' to '${recipient}'`,
        }), { status: 403, headers: { ...CORS, "Content-Type": "application/json" } });
      }
    }

    // Derive recipient user ID from delivery row — not from caller
    const recipientUserId = recipient === "store"
      ? delivery.store_user_id
      : delivery.driver_user_id;

    if (!recipientUserId) {
      return new Response(JSON.stringify({ ok: true, sent: false, reason: "no_recipient" }), {
        headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    // Look up template — server-owned, not caller-supplied
    const templates = recipient === "store" ? STORE_TEMPLATES : DRIVER_TEMPLATES;
    const tmpl = templates[event];
    if (!tmpl) {
      return new Response(JSON.stringify({ error: `Unknown event: ${event}` }), {
        status: 400, headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    // Write in-app notification
    await supabase.from("notifications").insert({
      user_id: recipientUserId,
      title: tmpl.en_title,
      body: tmpl.en_body,
      type: event,
      delivery_id,
    });

    // Send push via send-push (internal call uses service role)
    const pushRes = await supabase.functions.invoke("send-push", {
      body: {
        user_id: recipientUserId,
        title: tmpl.en_title,
        body: tmpl.en_body,
        data: { type: event, delivery_id },
      },
    });

    return new Response(
      JSON.stringify({ ok: true, sent: !pushRes.error }),
      { headers: { ...CORS, "Content-Type": "application/json" } },
    );
  } catch (e) {
    return new Response(JSON.stringify({ error: (e as Error).message }), {
      status: 500, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
});
