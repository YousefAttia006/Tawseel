import { supabase } from '@/integrations/supabase/client';

/**
 * Trigger processing of TRUSTED notification jobs for a delivery.
 * Jobs are created server-side by a trigger on delivery_events (only secured
 * lifecycle RPCs append those). The client supplies ONLY the delivery_id — it
 * cannot choose the event, recipient, template, title, or body. The deprecated
 * event/recipient params are accepted but ignored for call-site compatibility.
 */
async function sendDeliveryNotification(
  deliveryId: string,
  _event?: string,
  _recipient?: 'store' | 'driver',
) {
  try {
    await supabase.functions.invoke('send-delivery-notification', {
      body: { delivery_id: deliveryId },
    });
  } catch {
    // Fail silently — the durable job remains pending and can be retried/reconciled.
  }
}

/** @deprecated Use sendStoreEventNotification / sendDriverEventNotification */
export async function sendNotification(
  userId: string,
  _title: string,
  _body: string,
  type: string = 'info',
  deliveryId?: string,
  _data?: Record<string, unknown>
) {
  // Write in-app notification row directly (no arbitrary push)
  await supabase.from('notifications').insert({
    user_id: userId,
    title: _title,
    body: _body,
    type,
    delivery_id: deliveryId || null,
  });
}

/** Send a store-side notification for a delivery event */
export async function sendStoreEventNotification(
  event: string,
  _storeUserId: string,
  orderId: string
) {
  await sendDeliveryNotification(orderId, event, 'store');
}

/** Send a driver-side notification for a delivery event */
export async function sendDriverEventNotification(
  event: string,
  _driverUserId: string,
  orderId: string
) {
  await sendDeliveryNotification(orderId, event, 'driver');
}

/** Send a delivery status notification (called from DriverDashboard) */
export async function sendOrderStatusNotification(
  delivery: { id: string; store_user_id?: string; driver_user_id?: string },
  newStatus: string,
  _translations: unknown
) {
  const statusToStoreEvent: Record<string, string> = {
    driver_accepted:  'driver_found',
    arriving_pickup:  'driver_arriving',
    picked_up:        'order_picked_up',
    delivered:        'order_delivered',
    cancelled:        'order_cancelled',
  };
  const statusToDriverEvent: Record<string, string> = {
    delivered:  'earnings_updated',
    cancelled:  'order_cancelled',
  };

  const storeEvent = statusToStoreEvent[newStatus];
  if (storeEvent && delivery.store_user_id) {
    await sendDeliveryNotification(delivery.id, storeEvent, 'store');
  }

  const driverEvent = statusToDriverEvent[newStatus];
  if (driverEvent && delivery.driver_user_id) {
    await sendDeliveryNotification(delivery.id, driverEvent, 'driver');
  }
}

/** Send a delivery event notification (legacy wrapper) */
export async function sendOrderEventNotification(
  event: 'new_order' | 'driver_accepted' | 'arriving_pickup' | 'near_customer' | 'cancelled' | 'delivered',
  _targetUserId: string,
  deliveryId: string,
  _translations: unknown,
  _extraData?: Record<string, unknown>
) {
  const eventMap: Record<string, { event: string; recipient: 'store' | 'driver' }> = {
    new_order:        { event: 'new_request',     recipient: 'driver' },
    driver_accepted:  { event: 'driver_found',    recipient: 'store' },
    arriving_pickup:  { event: 'driver_arriving', recipient: 'store' },
    near_customer:    { event: 'driver_arriving', recipient: 'store' },
    cancelled:        { event: 'order_cancelled', recipient: 'store' },
    delivered:        { event: 'order_delivered', recipient: 'store' },
  };
  const mapped = eventMap[event];
  if (!mapped) return;
  await sendDeliveryNotification(deliveryId, mapped.event, mapped.recipient);
}
