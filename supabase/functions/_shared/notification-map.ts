/**
 * Trusted lifecycle → notification mapping (server-owned).
 * Mirrored in SQL (enqueue_notification_job). Unit-tested via vitest.
 *
 * A participant can only trigger a lifecycle TRANSITION (via a secured RPC, which
 * appends a delivery_event). The recipient, template, and content are derived here
 * from the trusted event — never from client-supplied event/recipient/title/body.
 *
 * Content excludes: pickup OTP, customer phone, exact private address, free text.
 */

export type Recipient = 'store' | 'driver';

export interface NotificationTemplate {
  recipient: Recipient;
  templateKey: string;
  en: { title: string; body: string };
  ar: { title: string; body: string };
}

/** Map a trusted lifecycle event_type to a notification template, or null if none. */
export const LIFECYCLE_TEMPLATES: Record<string, NotificationTemplate> = {
  driver_accepted: {
    recipient: 'store', templateKey: 'driver_found',
    en: { title: 'Driver Found', body: 'A driver accepted your delivery.' },
    ar: { title: 'تم العثور على مندوب', body: 'قبل مندوب طلبك.' },
  },
  arriving_pickup: {
    recipient: 'store', templateKey: 'driver_arrived',
    en: { title: 'Driver Arrived', body: 'Driver has arrived at your store.' },
    ar: { title: 'وصل المندوب', body: 'وصل المندوب إلى متجرك.' },
  },
  picked_up: {
    recipient: 'store', templateKey: 'order_picked_up',
    en: { title: 'Order Picked Up', body: 'Order is on the way to the customer.' },
    ar: { title: 'تم استلام الطلب', body: 'الطلب في طريقه إلى العميل.' },
  },
  arrived_destination: {
    recipient: 'store', templateKey: 'driver_at_destination',
    en: { title: 'Driver At Destination', body: 'Driver has reached the customer.' },
    ar: { title: 'وصل المندوب للعميل', body: 'وصل المندوب إلى موقع العميل.' },
  },
  delivered: {
    recipient: 'store', templateKey: 'order_delivered',
    en: { title: 'Order Delivered', body: 'The order has been delivered.' },
    ar: { title: 'تم تسليم الطلب', body: 'تم تسليم الطلب بنجاح.' },
  },
  cancelled: {
    recipient: 'driver', templateKey: 'order_cancelled',
    en: { title: 'Order Cancelled', body: 'The delivery has been cancelled.' },
    ar: { title: 'تم إلغاء الطلب', body: 'تم إلغاء الطلب.' },
  },
  earnings_under_review: {
    recipient: 'driver', templateKey: 'earnings_review',
    en: { title: 'Earnings Under Review', body: 'Your delivery earnings are being reviewed.' },
    ar: { title: 'الأرباح قيد المراجعة', body: 'أرباح توصيلتك قيد المراجعة.' },
  },
  earnings_resolved: {
    recipient: 'driver', templateKey: 'earnings_resolved',
    en: { title: 'Earnings Released', body: 'Your delivery earnings have been added.' },
    ar: { title: 'تم إصدار الأرباح', body: 'تمت إضافة أرباح توصيلتك.' },
  },
  earnings_appeal_submitted: {
    recipient: 'driver', templateKey: 'appeal_submitted',
    en: { title: 'Appeal Received', body: 'Your earnings appeal has been received and will be reviewed.' },
    ar: { title: 'تم استلام التظلم', body: 'تم استلام تظلّمك وسيتم مراجعته.' },
  },
  earnings_appeal_resolved: {
    recipient: 'driver', templateKey: 'appeal_resolved',
    en: { title: 'Appeal Reviewed', body: 'Your earnings appeal has been reviewed. Check your wallet.' },
    ar: { title: 'تمت مراجعة التظلم', body: 'تمت مراجعة تظلّمك. راجع محفظتك.' },
  },
};

export function templateForEvent(eventType: string): NotificationTemplate | null {
  return LIFECYCLE_TEMPLATES[eventType] ?? null;
}

/** Deterministic dedup key for one event/recipient/channel/template. */
export function dedupKey(
  deliveryId: string, eventType: string, recipientUserId: string,
  templateKey: string, channel: string,
): string {
  return [deliveryId, eventType, recipientUserId, templateKey, channel].join(':');
}

export function renderTemplate(t: NotificationTemplate, lang: 'ar' | 'en') {
  return lang === 'ar' ? t.ar : t.en;
}
