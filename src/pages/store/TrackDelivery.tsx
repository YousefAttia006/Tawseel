import { useSwipeBack } from '@/hooks/useSwipeBack';
import { useState, useEffect, useRef, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { ArrowLeft, Phone, User, CheckCircle, Star, XCircle, Clock, MessageCircle, AlertTriangle, Plus } from 'lucide-react';
import { useLanguage } from '@/i18n/LanguageContext';
import { useAuth } from '@/hooks/useAuth';
import { supabase } from '@/integrations/supabase/client';
import { useJsApiLoader, GoogleMap as GoogleMapComponent, Marker, OverlayView } from '@react-google-maps/api';
import { GoogleMapView } from '@/components/GoogleMap';
import { StatusBadge } from '@/components/StatusBadge';
import { ChatSheet } from '@/components/ChatSheet';
import { Button } from '@/components/ui/button';

const LIBRARIES: ('places' | 'geocoding')[] = ['places', 'geocoding'];

const MAP_STYLES: google.maps.MapTypeStyle[] = [
  { elementType: 'geometry', stylers: [{ color: '#f8f9fa' }] },
  { elementType: 'labels.text.stroke', stylers: [{ color: '#f8f9fa' }] },
  { elementType: 'labels.text.fill', stylers: [{ color: '#6b7280' }] },
  { featureType: 'road', elementType: 'geometry', stylers: [{ color: '#ffffff' }] },
  { featureType: 'road', elementType: 'geometry.stroke', stylers: [{ color: '#e5e7eb' }] },
  { featureType: 'road.highway', elementType: 'geometry', stylers: [{ color: '#f3f4f6' }] },
  { featureType: 'water', elementType: 'geometry', stylers: [{ color: '#dbeafe' }] },
  { featureType: 'poi', elementType: 'labels', stylers: [{ visibility: 'off' }] },
  { featureType: 'poi.park', elementType: 'geometry', stylers: [{ color: '#dcfce7' }] },
  { featureType: 'transit', stylers: [{ visibility: 'off' }] },
];

// Generate ghost driver positions scattered around a center point
function generateGhostDrivers(center: { lat: number; lng: number }, count = 5) {
  return Array.from({ length: count }, (_, i) => {
    const angle = (i / count) * 2 * Math.PI + Math.random() * 0.8;
    const dist = 0.008 + Math.random() * 0.012; // ~0.8–2km
    return {
      id: i,
      lat: center.lat + Math.cos(angle) * dist,
      lng: center.lng + Math.sin(angle) * dist,
      heading: Math.random() * 360,
    };
  });
}

// Timed message sequence for finding driver UX
const SEARCH_MESSAGES = [
  { en: 'Looking for available drivers…', ar: 'جارٍ البحث عن سائقين متاحين…', delay: 0 },
  { en: 'Scanning nearby drivers…', ar: 'فحص السائقين القريبين…', delay: 6000 },
  { en: 'A driver is close — connecting…', ar: 'يوجد سائق قريب — جارٍ التواصل…', delay: 14000 },
  { en: 'Confirming availability…', ar: 'جارٍ تأكيد التوافر…', delay: 22000 },
  { en: 'Almost there, one moment…', ar: 'لحظة واحدة فقط…', delay: 32000 },
  { en: 'Driver is on their way to you…', ar: 'السائق في طريقه إليك…', delay: 44000 },
];

function FindingDriverMap({ pickup, lang }: { pickup: { lat: number; lng: number }; lang: string }) {
  const apiKey = import.meta.env.VITE_GOOGLE_MAPS_API_KEY ?? '';
  const { isLoaded } = useJsApiLoader({ googleMapsApiKey: apiKey, libraries: LIBRARIES as any });
  const mapRef = useRef<google.maps.Map | null>(null);
  const [ghosts, setGhosts] = useState(() => generateGhostDrivers(pickup));
  const [msgIndex, setMsgIndex] = useState(0);
  const [pulse, setPulse] = useState(false);

  // Animate ghost drivers — drift slowly
  useEffect(() => {
    const interval = setInterval(() => {
      setGhosts(prev => prev.map(g => ({
        ...g,
        lat: g.lat + (Math.random() - 0.5) * 0.0004,
        lng: g.lng + (Math.random() - 0.5) * 0.0004,
        heading: g.heading + (Math.random() - 0.5) * 20,
      })));
    }, 2000);
    return () => clearInterval(interval);
  }, []);

  // Rotate messages with pulse flash
  useEffect(() => {
    const timers = SEARCH_MESSAGES.map((m, i) =>
      setTimeout(() => {
        setMsgIndex(i);
        setPulse(true);
        setTimeout(() => setPulse(false), 500);
      }, m.delay)
    );
    return () => timers.forEach(clearTimeout);
  }, []);

  const onLoad = useCallback((map: google.maps.Map) => {
    mapRef.current = map;
    map.panTo(pickup);
    map.setZoom(14);
  }, [pickup]);

  const msg = SEARCH_MESSAGES[msgIndex];

  if (!isLoaded) {
    return <div className="w-full h-full bg-secondary animate-pulse rounded-2xl" />;
  }

  return (
    <div className="relative w-full h-full rounded-2xl overflow-hidden">
      <GoogleMapComponent
        mapContainerClassName="w-full h-full"
        center={pickup}
        zoom={14}
        onLoad={onLoad}
        options={{
          disableDefaultUI: true,
          styles: MAP_STYLES,
          gestureHandling: 'none',
          zoomControl: false,
        }}
      >
        {/* Pickup marker */}
        <Marker
          position={pickup}
          icon={{
            path: google.maps.SymbolPath.CIRCLE,
            scale: 10,
            fillColor: '#00C878',
            fillOpacity: 1,
            strokeColor: '#fff',
            strokeWeight: 3,
          }}
        />

        {/* Ghost driver markers */}
        {ghosts.map(g => (
          <OverlayView
            key={g.id}
            position={{ lat: g.lat, lng: g.lng }}
            mapPaneName={OverlayView.OVERLAY_MOUSE_TARGET}
          >
            <div
              className="flex items-center justify-center"
              style={{
                transform: 'translate(-50%, -50%)',
                width: 32,
                height: 32,
              }}
            >
              <svg width="32" height="32" viewBox="0 0 32 32" style={{ transform: `rotate(${g.heading}deg)` }}>
                <circle cx="16" cy="16" r="14" fill="white" stroke="#e5e7eb" strokeWidth="1.5" />
                <text x="16" y="21" textAnchor="middle" fontSize="16" fill="#111827">🛵</text>
              </svg>
            </div>
          </OverlayView>
        ))}
      </GoogleMapComponent>

      {/* Pulsing radar ring on pickup */}
      <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
        <div className="absolute w-20 h-20 rounded-full border-2 border-primary/30 animate-ping" style={{ animationDuration: '2s' }} />
        <div className="absolute w-32 h-32 rounded-full border border-primary/15 animate-ping" style={{ animationDuration: '2.8s', animationDelay: '0.4s' }} />
      </div>

      {/* Message pill at the bottom of the map */}
      <div className="absolute bottom-3 left-3 right-3">
        <div className={`bg-white/95 backdrop-blur-sm rounded-xl px-4 py-2.5 shadow-lg flex items-center gap-2.5 transition-opacity duration-300 ${pulse ? 'opacity-60' : 'opacity-100'}`}>
          <span className="relative flex h-2.5 w-2.5 shrink-0">
            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-primary opacity-75" />
            <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-primary" />
          </span>
          <p className="text-xs font-semibold text-gray-800 leading-tight">
            {lang === 'ar' ? msg.ar : msg.en}
          </p>
        </div>
      </div>
    </div>
  );
}

const numericId = (id: string) => {
  const hex = id.replace(/-/g, '').slice(0, 8);
  return (parseInt(hex, 16) % 100000000).toString().padStart(8, '0');
};
const supportWhatsApp = (orderId: string) =>
  `https://wa.me/201055330021?text=${encodeURIComponent(`Support needed for Order #${numericId(orderId)}`)}`;

import { Textarea } from '@/components/ui/textarea';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';

const statusSteps = [
  'finding_driver', 'driver_accepted', 'arriving_pickup', 'picked_up', 'en_route', 'delivered'
] as const;

export default function TrackDelivery() {
  const { t, lang } = useLanguage();
  const { user } = useAuth();
  const { id } = useParams();
  const navigate = useNavigate();
  useSwipeBack();
  const [delivery, setDelivery] = useState<any>(null);
  const [driverProfile, setDriverProfile] = useState<any>(null);
  const [driverLocation, setDriverLocation] = useState<{lat: number; lng: number} | null>(null);
  const [showRating, setShowRating] = useState(false);
  const [rating, setRating] = useState(5);
  const [ratingComment, setRatingComment] = useState('');
  const [ratingReasons, setRatingReasons] = useState<string[]>([]);
  const [hasRated, setHasRated] = useState(false);
  const [statusHistory, setStatusHistory] = useState<any[]>([]);
  const [etaText, setEtaText] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const [cancelMode, setCancelMode] = useState<'refund' | 'credit' | null>(null);
  const [retryingRefund, setRetryingRefund] = useState(false);
  const [pickupOtp, setPickupOtp] = useState<string | null>(null);
  const [storeResponseSent, setStoreResponseSent] = useState(false);
  const [responseCountdown, setResponseCountdown] = useState<number | null>(null);

  // 2-minute Store response window — starts when driver marks arriving_pickup.
  // Records 'no_response' if Store does not tap a button. This is distinct from
  // 'arrived' (Store confirmed) and preserves audit clarity for disputes.
  useEffect(() => {
    if (!delivery || !user) return;
    if (delivery.status !== 'arriving_pickup' || delivery.store_response || storeResponseSent) {
      setResponseCountdown(null);
      return;
    }
    const WINDOW_S = 120; // 2 minutes
    const startedAt = delivery.arrived_pickup_at
      ? Math.floor((Date.now() - new Date(delivery.arrived_pickup_at).getTime()) / 1000)
      : 0;
    const remaining = Math.max(0, WINDOW_S - startedAt);
    setResponseCountdown(remaining);
    if (remaining === 0) {
      recordStoreResponse('no_response');
      return;
    }
    const tick = setInterval(() => {
      setResponseCountdown(prev => {
        if (prev === null || prev <= 1) {
          clearInterval(tick);
          recordStoreResponse('no_response');
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(tick);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [delivery?.status, delivery?.store_response, storeResponseSent, delivery?.arrived_pickup_at]);

  // Fetch OTP when driver arrives at pickup
  useEffect(() => {
    if (!id || !delivery) return;
    if (delivery.status !== 'arriving_pickup') { setPickupOtp(null); return; }
    const fetchOtp = async () => {
      const { data } = await supabase.from('delivery_otps').select('otp_code').eq('delivery_id', id).maybeSingle();
      setPickupOtp(data?.otp_code ?? null);
    };
    fetchOtp();
    // Re-fetch every 10s in case OTP rotated
    const interval = setInterval(fetchOtp, 10000);
    return () => clearInterval(interval);
  }, [id, delivery?.status]);

  useEffect(() => {
    if (!id) return;
    const fetch = async () => {
      const { data } = await supabase.from('deliveries').select('*').eq('id', id).maybeSingle();
      if (data) {
        setDelivery(data);
        if (data.driver_user_id) {
          const { data: dp } = await supabase.from('driver_profiles').select('full_name, phone, plate_number, vehicle_type, rating, current_lat, current_lng').eq('user_id', data.driver_user_id).maybeSingle();
          if (dp) {
            setDriverProfile(dp);
            if (dp.current_lat && dp.current_lng) setDriverLocation({ lat: dp.current_lat, lng: dp.current_lng });
          }
        }
      }
      // Fetch status history
      const { data: history } = await supabase.from('order_status_history')
        .select('*').eq('delivery_id', id).order('created_at', { ascending: true });
      if (history) setStatusHistory(history);
    };
    fetch();

    supabase.from('ratings').select('id').eq('delivery_id', id).maybeSingle()
      .then(({ data }) => { if (data) setHasRated(true); });

    const channel = supabase
      .channel(`delivery-${id}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'deliveries', filter: `id=eq.${id}` }, (payload) => {
        const updated = payload.new as any;
        setDelivery((prev: any) => {
          // Driver just accepted — fetch their profile
          if (updated.driver_user_id && prev?.driver_user_id !== updated.driver_user_id) {
            supabase.from('driver_profiles')
              .select('full_name, phone, plate_number, vehicle_type, rating, current_lat, current_lng')
              .eq('user_id', updated.driver_user_id).maybeSingle()
              .then(({ data: dp }) => {
                if (dp) {
                  setDriverProfile(dp);
                  if (dp.current_lat && dp.current_lng) setDriverLocation({ lat: dp.current_lat, lng: dp.current_lng });
                }
              });
          }
          return updated;
        });
      })
      .subscribe();

    return () => { supabase.removeChannel(channel); };
  }, [id]);

  // Poll driver location for live tracking
  useEffect(() => {
    if (!delivery?.driver_user_id || delivery.status === 'delivered' || delivery.status === 'cancelled') return;
    const interval = setInterval(async () => {
      const { data } = await supabase.from('driver_locations')
        .select('lat, lng')
        .eq('delivery_id', delivery.id)
        .order('recorded_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      if (data) setDriverLocation({ lat: data.lat, lng: data.lng });
    }, 5000);
    return () => clearInterval(interval);
  }, [delivery]);

  // ETA calculation using Google Maps Directions API
  useEffect(() => {
    if (!delivery || !driverLocation) { setEtaText(null); return; }
    if (['delivered', 'cancelled', 'finding_driver'].includes(delivery.status)) { setEtaText(null); return; }
    if (!window.google?.maps?.DirectionsService) { setEtaText(null); return; }

    // Determine destination: before pickup → store, after pickup → customer
    const isBeforePickup = ['driver_accepted', 'arriving_pickup'].includes(delivery.status);
    const dest = isBeforePickup
      ? (delivery.pickup_lat ? { lat: delivery.pickup_lat, lng: delivery.pickup_lng } : null)
      : (delivery.dropoff_lat ? { lat: delivery.dropoff_lat, lng: delivery.dropoff_lng } : null);

    if (!dest) { setEtaText(null); return; }

    const svc = new google.maps.DirectionsService();
    svc.route({
      origin: driverLocation,
      destination: dest,
      travelMode: google.maps.TravelMode.DRIVING,
    }, (result, status) => {
      if (status === google.maps.DirectionsStatus.OK && result) {
        const duration = result.routes?.[0]?.legs?.[0]?.duration?.text;
        if (duration) {
          const prefix = isBeforePickup
            ? (t.delivery as any).etaToPickup || 'ETA to pickup'
            : (t.delivery as any).etaToDropoff || 'ETA to customer';
          setEtaText(`${prefix}: ${duration}`);
        } else {
          setEtaText(null);
        }
      } else {
        setEtaText(null);
      }
    });
  }, [driverLocation, delivery?.status, delivery?.pickup_lat, delivery?.dropoff_lat, t]);

  const cancelOrder = async (mode: 'refund' | 'credit') => {
    if (!delivery || !user) return;
    setCancelling(true);
    try {
      // The edge function cancels the delivery (service role — bypasses RLS, since
      // stores have no UPDATE policy on deliveries) AND processes the refund/credit.
      const { data, error: fnError } = await supabase.functions.invoke('refund-delivery', {
        body: { delivery_id: delivery.id, mode },
      });

      if (fnError || !data?.success) {
        // Cancellation itself failed — surface it (order is NOT cancelled).
        toast.error(data?.error || fnError?.message || 'Could not cancel the order. Please try again.');
        return;
      }

      // Order is cancelled. Report the money outcome.
      if (data.refunded) {
        const amt = data.amount_egp;
        toast.success(
          data.mode === 'credit'
            ? `Order cancelled. ${amt} EGP added to your store credit for the next order.`
            : `Order cancelled. ${amt} EGP refund initiated to your card (3–7 business days).`
        );
      } else if (data.reason === 'no_charge') {
        toast.success('Order cancelled.');
      } else {
        // Cancelled, but the refund/credit could not be completed — show the real reason.
        toast.warning(data.refund_error || 'Order cancelled, but the refund could not be processed automatically — our team will handle it.');
      }
      navigate('/store');
    } catch {
      toast.error(t.common.error);
    } finally {
      setShowCancelConfirm(false);
      setCancelMode(null);
      setCancelling(false);
    }
  };


  const retryRefund = async (mode: 'refund' | 'credit') => {
    if (!delivery || !user) return;
    setRetryingRefund(true);
    try {
      const { data, error: fnError } = await supabase.functions.invoke('refund-delivery', {
        body: { delivery_id: delivery.id, mode },
      });
      if (fnError || !data?.success) {
        toast.error(data?.error || fnError?.message || 'Refund request failed. Please try again.');
        return;
      }
      if (data.refunded) {
        const amt = data.amount_egp;
        toast.success(
          mode === 'credit'
            ? `${amt} EGP added to your store credit.`
            : `${amt} EGP refund initiated to your card (3–7 business days).`
        );
      } else if (data.reason === 'no_charge') {
        toast.success('No charge was found for this order.');
      } else if (data.reason === 'already_processed') {
        toast.success('Refund was already processed.');
      } else {
        toast.warning(data.refund_error || 'Refund could not be processed automatically — our team will handle it.');
      }
    } catch {
      toast.error(t.common.error);
    } finally {
      setRetryingRefund(false);
    }
  };

  // Server-authoritative: the RPC owns the timestamp, authorization check, and audit event.
  // 'no_response' is only written by expire_store_arrival_responses (server timeout worker);
  // the client requests a state refresh instead of writing it directly.
  const recordStoreResponse = async (response: 'arrived' | 'not_arrived' | 'order_not_ready' | 'no_response') => {
    if (!delivery || !user) return;
    if (response === 'no_response') {
      // On timeout the client refreshes state — the server timeout worker writes 'no_response'.
      setStoreResponseSent(true);
      return;
    }
    const { error } = await supabase.rpc('record_store_arrival_response', {
      p_delivery_id: delivery.id,
      p_response: response,
    });
    if (!error) setStoreResponseSent(true);
  };

  // Reason codes — serious=true creates an Admin incident; store_fault=true means
  // the complaint may reflect Store packing rather than Rider error (no auto-penalty).
  const REASON_CODES: { id: string; en: string; ar: string; serious?: boolean; store_fault?: boolean }[] = [
    { id: 'late_pickup',            en: 'Late arrival at Store',        ar: 'وصل السائق متأخراً إلى المتجر' },
    { id: 'late_delivery',          en: 'Late delivery',                ar: 'تأخر في التوصيل' },
    { id: 'no_insulated_bag',       en: 'No insulated delivery bag',    ar: 'لم يستخدم حقيبة عازلة' },
    { id: 'order_not_delivered',    en: 'Order not delivered',          ar: 'لم يتم تسليم الطلب',            serious: true },
    { id: 'order_damaged',          en: 'Order damaged or spilled',     ar: 'الطلب تالف أو انسكب',           serious: true },
    { id: 'rider_unreachable',      en: 'Rider unreachable',            ar: 'لا يمكن التواصل مع السائق' },
    { id: 'wrong_rider',            en: 'Wrong Rider',                  ar: 'السائق المستلِم غير المعين',      serious: true },
    { id: 'wrong_vehicle',          en: 'Wrong vehicle',                ar: 'مركبة مختلفة عن المسجلة' },
    { id: 'wrong_plate',            en: 'Wrong plate number',           ar: 'لوحة تسجيل مختلفة' },
    { id: 'unprofessional',         en: 'Unprofessional behaviour',     ar: 'سلوك غير مهني',                  serious: true },
    { id: 'pickup_not_followed',    en: 'Pickup procedure not followed',ar: 'لم يتبع إجراءات الاستلام',       serious: true },
    { id: 'wrong_or_missing_item',  en: 'Wrong or missing item',        ar: 'صنف خاطئ أو مفقود',              store_fault: true },
    { id: 'other',                  en: 'Other',                        ar: 'سبب آخر' },
  ];

  const toggleReason = (id: string) =>
    setRatingReasons(prev => prev.includes(id) ? prev.filter(r => r !== id) : [...prev, id]);

  const submitRating = async () => {
    if (!delivery || !user) return;
    if (ratingReasons.includes('other') && !ratingComment.trim()) {
      toast.error(lang === 'ar' ? 'يرجى كتابة السبب' : 'Please describe the issue');
      return;
    }
    const isSerious = rating <= 2 ||
      ratingReasons.some(r => REASON_CODES.find(c => c.id === r)?.serious);
    const { error } = await supabase.from('ratings').insert({
      delivery_id: delivery.id,
      store_user_id: user.id,
      driver_user_id: delivery.driver_user_id,
      rating,
      comment: ratingComment || null,
      reason_codes: ratingReasons,
      is_serious_complaint: isSerious,
    });
    if (error) toast.error(t.common.error);
    else {
      toast.success(t.common.success);
      setHasRated(true);
      setShowRating(false);
    }
  };

  if (!delivery) return <div className="min-h-[100dvh] flex items-center justify-center text-muted-foreground">{t.common.loading}</div>;

  // Delivery created before payment — waiting for webhook to confirm payment and activate it
  if (delivery.status === 'pending') {
    return (
      <div className="min-h-[100dvh] bg-background safe-top flex flex-col items-center justify-center gap-4 px-6 text-center">
        <div className="w-14 h-14 rounded-full border-4 border-primary border-t-transparent animate-spin" />
        <p className="text-base font-bold">{delivery.payment_status === 'paid' ? 'Confirming payment…' : (lang === 'ar' ? 'لم يكتمل الدفع' : 'Payment not completed')}</p>
        <p className="text-sm text-muted-foreground">{delivery.payment_status === 'paid' ? (lang === 'ar' ? 'يرجى الانتظار قليلاً.' : 'Please wait a moment.') : (lang === 'ar' ? 'يمكنك إلغاء هذا الطلب.' : 'You can cancel this order.')}</p>
        <button
          className="mt-4 text-sm text-muted-foreground underline underline-offset-2"
          onClick={() => setShowCancelConfirm(true)}
          disabled={cancelling}
        >
          {lang === 'ar' ? 'إلغاء الطلب' : 'Cancel order'}
        </button>
        {showCancelConfirm && (
          <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40" onClick={() => setShowCancelConfirm(false)}>
            <div className="bg-card rounded-t-3xl w-full max-w-lg p-6 space-y-5 shadow-2xl" onClick={e => e.stopPropagation()}>
              <div className="flex flex-col items-center gap-1 text-center">
                <div className="w-10 h-10 rounded-full bg-destructive/10 flex items-center justify-center mb-1">
                  <AlertTriangle className="w-5 h-5 text-destructive" />
                </div>
                <h3 className="text-base font-bold">{lang === 'ar' ? 'إلغاء الطلب' : 'Cancel Order'}</h3>
                <p className="text-sm text-muted-foreground">
                  {lang === 'ar' ? 'لم يتم الدفع. سيُلغى الطلب.' : 'No payment was made. The order will be cancelled.'}
                </p>
              </div>
              <div className="flex gap-3">
                <Button variant="outline" className="flex-1 h-11 rounded-xl" onClick={() => setShowCancelConfirm(false)} disabled={cancelling}>
                  {lang === 'ar' ? 'رجوع' : 'Back'}
                </Button>
                <Button className="flex-1 h-11 rounded-xl bg-destructive hover:bg-destructive/90" onClick={() => cancelOrder('credit')} disabled={cancelling}>
                  {cancelling ? <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" /> : (lang === 'ar' ? 'تأكيد الإلغاء' : 'Confirm cancel')}
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  const currentStep = statusSteps.indexOf(delivery.status as any);
  const isActive = !['delivered', 'cancelled'].includes(delivery.status);

  return (
    <div className="min-h-[100dvh] bg-background safe-top flex flex-col">
      <div className="px-5 pt-6 pb-3 flex items-center gap-3">
        <button onClick={() => navigate(-1)} className="icon-btn -ml-2">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <h1 className="text-lg font-bold">{t.delivery.trackDelivery}</h1>
      </div>

      {/* Route map — shown only after a driver is assigned */}
      {delivery.status !== 'finding_driver' && (
        <GoogleMapView
          className="mx-5 h-56 mb-4"
          pickupLocation={delivery.pickup_lat ? { lat: delivery.pickup_lat, lng: delivery.pickup_lng } : undefined}
          dropoffLocation={delivery.dropoff_lat ? { lat: delivery.dropoff_lat, lng: delivery.dropoff_lng } : undefined}
          driverLocation={driverLocation}
          pickupLabel="Pickup"
          dropoffLabel="Dropoff"
          showDriver={!!driverLocation && isActive}
        />
      )}

      <div className="px-5 mb-4">
        <div className="flex items-center gap-2 flex-wrap">
          <StatusBadge status={delivery.status} />
          {etaText && (
            <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-primary/10 text-primary">
              <Clock className="w-3 h-3" /> {etaText}
            </span>
          )}
        </div>
        <div className="mt-4 flex items-center gap-1">
          {statusSteps.map((_, i) => (
            <div
              key={i}
              className={`flex-1 h-1 rounded-full transition-colors ${
                i <= currentStep ? 'bg-accent' : 'bg-border'
              }`}
            />
          ))}
        </div>
      </div>

      <div className="px-5 flex-1 space-y-4 pb-8">
        {delivery.status === 'finding_driver' && (
          <div className="rise-in space-y-3">
            {/* Uber-like finding driver map */}
            {delivery.pickup_lat && delivery.pickup_lng && (
              <div className="h-72 rounded-2xl overflow-hidden shadow-sm">
                <FindingDriverMap
                  pickup={{ lat: delivery.pickup_lat, lng: delivery.pickup_lng }}
                  lang={lang}
                />
              </div>
            )}

            {/* Action row: new order + cancel */}
            <div className="flex gap-2">
              <Button
                variant="outline"
                className="flex-1 h-11 rounded-xl gap-2 font-semibold"
                onClick={() => navigate('/store/create')}
              >
                <Plus className="w-4 h-4" />
                {lang === 'ar' ? 'طلب جديد' : 'New Order'}
              </Button>
              <Button
                variant="outline"
                className="flex-1 h-11 rounded-xl text-destructive border-destructive/30 hover:bg-destructive/5 gap-2 font-semibold"
                onClick={() => setShowCancelConfirm(true)}
              >
                <XCircle className="w-4 h-4" />
                {lang === 'ar' ? 'إلغاء' : 'Cancel'}
              </Button>
            </div>
          </div>
        )}

        {/* Cancel confirmation — step 1: pick refund or credit */}
        {showCancelConfirm && !cancelMode && (
          <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40" onClick={() => setShowCancelConfirm(false)}>
            <div className="bg-card rounded-t-3xl w-full max-w-lg p-6 space-y-5 shadow-2xl" onClick={e => e.stopPropagation()}>
              <div className="flex flex-col items-center gap-1 text-center">
                <div className="w-10 h-10 rounded-full bg-destructive/10 flex items-center justify-center mb-1">
                  <AlertTriangle className="w-5 h-5 text-destructive" />
                </div>
                <h3 className="text-base font-bold">{lang === 'ar' ? 'إلغاء الطلب' : 'Cancel Order'}</h3>
                <p className="text-sm text-muted-foreground">
                  {lang === 'ar'
                    ? 'تم خصم قيمة الطلب من بطاقتك. كيف تريد استرداد المبلغ؟'
                    : 'The delivery fee was charged to your card. How would you like it returned?'}
                </p>
              </div>

              <div className="space-y-3">
                {/* Option A: Refund to card */}
                <button
                  onClick={() => setCancelMode('refund')}
                  className="w-full flex items-start gap-4 p-4 rounded-2xl border border-border hover:border-primary hover:bg-primary/5 transition-colors text-left"
                >
                  <div className="w-10 h-10 rounded-xl bg-blue-50 flex items-center justify-center shrink-0">
                    <span className="text-lg">💳</span>
                  </div>
                  <div>
                    <p className="text-sm font-semibold">{lang === 'ar' ? 'استرداد للبطاقة' : 'Refund to card'}</p>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      {lang === 'ar' ? 'يصل خلال 3–7 أيام عمل' : 'Arrives in 3–7 business days'}
                    </p>
                  </div>
                </button>

                {/* Option B: Store credit */}
                <button
                  onClick={() => setCancelMode('credit')}
                  className="w-full flex items-start gap-4 p-4 rounded-2xl border border-border hover:border-primary hover:bg-primary/5 transition-colors text-left"
                >
                  <div className="w-10 h-10 rounded-xl bg-green-50 flex items-center justify-center shrink-0">
                    <span className="text-lg">🎁</span>
                  </div>
                  <div>
                    <p className="text-sm font-semibold">{lang === 'ar' ? 'رصيد للطلب القادم' : 'Store credit for next order'}</p>
                    <p className="text-xs text-muted-foreground mt-0.5">
                      {lang === 'ar' ? 'فوري — يُخصم تلقائياً من الطلب التالي' : 'Instant — auto-applied to your next order'}
                    </p>
                  </div>
                </button>
              </div>

              <Button variant="ghost" className="w-full h-11 rounded-xl text-muted-foreground" onClick={() => setShowCancelConfirm(false)}>
                {lang === 'ar' ? 'العودة' : 'Go back'}
              </Button>
            </div>
          </div>
        )}

        {/* Cancel confirmation — step 2: confirm chosen mode */}
        {showCancelConfirm && cancelMode && (
          <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/40" onClick={() => setCancelMode(null)}>
            <div className="bg-card rounded-t-3xl w-full max-w-lg p-6 space-y-4 shadow-2xl" onClick={e => e.stopPropagation()}>
              <div className="flex flex-col items-center gap-1 text-center">
                <p className="text-base font-bold">
                  {cancelMode === 'refund'
                    ? (lang === 'ar' ? 'تأكيد الاسترداد للبطاقة' : 'Confirm refund to card')
                    : (lang === 'ar' ? 'تأكيد الرصيد' : 'Confirm store credit')}
                </p>
                <p className="text-sm text-muted-foreground">
                  {cancelMode === 'refund'
                    ? (lang === 'ar' ? 'سيُلغى الطلب ويُسترد المبلغ لبطاقتك.' : 'Order will be cancelled and the amount refunded to your card.')
                    : (lang === 'ar' ? 'سيُلغى الطلب ويُضاف المبلغ كرصيد لطلبك القادم.' : 'Order will be cancelled and the amount added as credit to your next order.')}
                </p>
              </div>
              <div className="flex gap-3">
                <Button variant="outline" className="flex-1 h-11 rounded-xl" onClick={() => setCancelMode(null)} disabled={cancelling}>
                  {lang === 'ar' ? 'رجوع' : 'Back'}
                </Button>
                <Button
                  className="flex-1 h-11 rounded-xl bg-destructive hover:bg-destructive/90"
                  onClick={() => cancelOrder(cancelMode)}
                  disabled={cancelling}
                >
                  {cancelling
                    ? <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                    : (lang === 'ar' ? 'تأكيد الإلغاء' : 'Confirm cancel')}
                </Button>
              </div>
            </div>
          </div>
        )}

        {delivery.status === 'cancelled' && (
          <div className="bg-destructive/10 rounded-2xl border border-destructive/20 p-5 flex flex-col items-center gap-3 text-center">
            <XCircle className="w-10 h-10 text-destructive" />
            <p className="text-sm font-bold text-destructive">{t.cancellation?.orderCancelled || 'Order Cancelled'}</p>
            {delivery.cancelled_at && (
              <p className="text-xs text-muted-foreground">{new Date(delivery.cancelled_at).toLocaleTimeString()}</p>
            )}
            {delivery.payment_status === 'paid' && !retryingRefund && (
              <div className="flex flex-col gap-2 w-full mt-1">
                <p className="text-xs text-muted-foreground">
                  {lang === 'ar' ? 'تم خصم قيمة الطلب. هل تريد استرداده؟' : 'The delivery fee was charged. Get it back:'}
                </p>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    className="flex-1 rounded-xl text-xs gap-1"
                    onClick={() => retryRefund('refund')}
                  >
                    💳 {lang === 'ar' ? 'استرداد للبطاقة' : 'Refund to card'}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    className="flex-1 rounded-xl text-xs gap-1"
                    onClick={() => retryRefund('credit')}
                  >
                    🎁 {lang === 'ar' ? 'رصيد' : 'Store credit'}
                  </Button>
                </div>
              </div>
            )}
            {retryingRefund && (
              <span className="w-5 h-5 border-2 border-destructive border-t-transparent rounded-full animate-spin" />
            )}
          </div>
        )}

        <div className="bg-card rounded-xl p-4 border border-border space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">{lang === 'ar' ? 'رقم الطلب' : 'Order ID'}</p>
            <span className="text-xs font-mono font-bold tracking-wider">#{numericId(delivery.id)}</span>
          </div>
          <div className="border-t border-border" />
          <div>
            <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">{t.store.pickupAddress}</p>
            <p className="text-sm font-medium">{delivery.pickup_address}</p>
          </div>
          <div className="border-t border-border" />
          <div>
            <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">{t.store.dropoffAddress}</p>
            <p className="text-sm font-medium">{delivery.dropoff_address}</p>
          </div>
          {delivery.cash_amount > 0 && (
            <>
              <div className="border-t border-border" />
              <div className="flex justify-between items-center">
                <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wider">{t.store.cashAmount}</p>
                <p className="text-sm font-bold">{delivery.cash_amount} {t.common.egp}</p>
              </div>
            </>
          )}
          {delivery.notes && (
            <>
              <div className="border-t border-border" />
              <p className="text-xs text-muted-foreground">{delivery.notes}</p>
            </>
          )}
        </div>

        {/* Driver info with chat + call */}
        {driverProfile && currentStep >= 1 && (
          <div className="bg-card rounded-xl p-4 border border-border">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-secondary flex items-center justify-center">
                <User className="w-5 h-5 text-muted-foreground" />
              </div>
              <div className="flex-1">
                <p className="text-sm font-semibold">{driverProfile.full_name}</p>
                <p className="text-xs text-muted-foreground">★ {driverProfile.rating?.toFixed(1)} · {driverProfile.plate_number}</p>
              </div>
              <div className="flex gap-2">
                {driverProfile.phone && (
                  <a href={`tel:${driverProfile.phone}`}>
                    <Button size="icon" variant="outline" className="rounded-full h-9 w-9">
                      <Phone className="w-4 h-4" />
                    </Button>
                  </a>
                )}
                {isActive && <ChatSheet deliveryId={delivery.id} otherUserName={driverProfile.full_name} />}
              </div>
            </div>
          </div>
        )}

        {/* Pickup OTP + Store response — shown when driver has marked arrival */}
        {delivery.status === 'arriving_pickup' && (
          <div className="space-y-3">
            <div className="bg-primary/5 border-2 border-primary/20 rounded-2xl p-4 text-center space-y-1">
              <p className="text-xs font-bold text-primary uppercase tracking-widest">
                {lang === 'ar' ? 'كود الاستلام — أعطه للسائق' : 'Pickup Code — give this to the driver'}
              </p>
              {pickupOtp ? (
                <p className="text-4xl font-black tracking-[0.35em] text-primary">{pickupOtp}</p>
              ) : (
                <p className="text-sm text-muted-foreground animate-pulse">
                  {lang === 'ar' ? 'جارٍ إنشاء الكود...' : 'Generating code…'}
                </p>
              )}
            </div>
            {!storeResponseSent && !delivery.store_response && (
              <div className="bg-card border border-border rounded-2xl p-4 space-y-3">
                <div className="text-center space-y-0.5">
                  <p className="text-sm font-semibold">
                    {lang === 'ar' ? 'هل وصل السائق؟' : 'Did the Rider arrive?'}
                  </p>
                  {responseCountdown !== null && responseCountdown > 0 && (
                    <p className="text-xs text-muted-foreground">
                      {lang === 'ar'
                        ? `سيُسجَّل "لا استجابة" تلقائياً خلال ${Math.floor(responseCountdown / 60)}:${String(responseCountdown % 60).padStart(2, '0')}`
                        : `Auto-records "no response" in ${Math.floor(responseCountdown / 60)}:${String(responseCountdown % 60).padStart(2, '0')}`}
                    </p>
                  )}
                </div>
                <div className="space-y-2">
                  <Button
                    onClick={() => recordStoreResponse('arrived')}
                    className="w-full h-11 rounded-xl font-bold bg-accent hover:bg-accent/90 text-accent-foreground"
                  >
                    {lang === 'ar' ? 'نعم، وصل السائق' : 'Yes, the Rider arrived'}
                  </Button>
                  <Button
                    onClick={() => recordStoreResponse('order_not_ready')}
                    variant="outline"
                    className="w-full h-11 rounded-xl font-medium border-warning text-warning hover:bg-warning/10"
                  >
                    {lang === 'ar' ? 'وصل السائق ولكن الطلب غير جاهز' : 'Rider arrived, order is not ready'}
                  </Button>
                  <Button
                    onClick={() => recordStoreResponse('not_arrived')}
                    variant="outline"
                    className="w-full h-11 rounded-xl font-medium border-destructive/50 text-destructive hover:bg-destructive/5"
                  >
                    {lang === 'ar' ? 'لا، لم يصل السائق' : 'No, the Rider did not arrive'}
                  </Button>
                </div>
              </div>
            )}
            {(storeResponseSent || delivery.store_response) && (
              <div className="flex items-center gap-2 text-sm font-medium justify-center text-accent">
                <CheckCircle className="w-4 h-4" />
                {lang === 'ar' ? 'تم تسجيل ردّك' : 'Response recorded'}
              </div>
            )}
          </div>
        )}
        {delivery.store_confirmed_handover && delivery.status === 'picked_up' && (
          <div className="flex items-center gap-2 text-accent text-sm font-medium justify-center">
            <CheckCircle className="w-4 h-4" />
            {t.store.handoverConfirmed}
          </div>
        )}

        {/* Contact Support */}
        {isActive && (
          <a href={supportWhatsApp(delivery.id)} target="_blank" rel="noopener noreferrer" className="block">
            <Button variant="outline" size="sm" className="w-full gap-2 rounded-xl text-[#25D366] border-[#25D366] hover:bg-[#25D366]/10">
              <MessageCircle className="w-3.5 h-3.5" />
              {lang === 'ar' ? 'تواصل مع الدعم' : 'Contact Support'}
            </Button>
          </a>
        )}

        {/* Rating */}
        {delivery.status === 'delivered' && !hasRated && !showRating && (
          <Button onClick={() => setShowRating(true)} variant="outline" className="w-full h-12 font-bold rounded-xl gap-2">
            <Star className="w-4 h-4" />
            {t.store.rateDriver}
          </Button>
        )}
        {showRating && (
          <div className="bg-card rounded-xl p-4 border border-border space-y-3">
            <p className="text-sm font-semibold">{t.store.rateDriver}</p>
            <div className="flex gap-2 justify-center">
              {[1, 2, 3, 4, 5].map((s) => (
                <button key={s} onClick={() => { setRating(s); if (s > 3) setRatingReasons([]); }} className="p-1">
                  <Star className={cn('w-8 h-8', s <= rating ? 'text-warning fill-warning' : 'text-border')} />
                </button>
              ))}
            </div>
            <div className="space-y-1.5">
              <p className="text-xs text-muted-foreground font-medium">
                {lang === 'ar' ? 'هل هناك مشكلة؟ (اختياري)' : 'Any issues? (optional)'}
              </p>
              <div className="flex flex-wrap gap-2">
                {REASON_CODES.map(rc => (
                  <button
                    key={rc.id}
                    onClick={() => toggleReason(rc.id)}
                    className={cn(
                      'px-3 py-1.5 rounded-full text-xs font-medium border transition-colors',
                      ratingReasons.includes(rc.id)
                        ? rc.serious
                          ? 'bg-destructive/10 border-destructive/40 text-destructive'
                          : 'bg-warning/10 border-warning/40 text-warning'
                        : 'bg-secondary border-border text-muted-foreground',
                    )}
                  >
                    {lang === 'ar' ? rc.ar : rc.en}
                  </button>
                ))}
              </div>
              {ratingReasons.includes('wrong_or_missing_item') && (
                <p className="text-[10px] text-muted-foreground bg-secondary rounded-lg px-2 py-1.5">
                  {lang === 'ar'
                    ? 'ملاحظة: قد تكون هذه المشكلة من التغليف في المتجر وليست خطأ السائق. سيراجعها الإدارة.'
                    : 'Note: this may be a Store packing issue, not the Rider\'s fault. Admin will review.'}
                </p>
              )}
            </div>
            <Textarea
              placeholder={t.store.ratingComment}
              value={ratingComment}
              onChange={(e) => setRatingComment(e.target.value)}
              rows={2}
              className="resize-none"
            />
            <Button onClick={submitRating} className="w-full h-12 font-bold rounded-xl">
              {t.store.submitRating}
            </Button>
          </div>
        )}

        {/* Status History Timeline */}
        {statusHistory.length > 0 && (
          <div className="bg-card rounded-xl p-4 border border-border">
            <p className="text-xs font-semibold mb-3">{t.delivery.trackDelivery}</p>
            <div className="space-y-2">
              {statusHistory.map((sh, i) => (
                <div key={sh.id} className="flex items-center gap-3">
                  <div className={cn('w-2 h-2 rounded-full', i === statusHistory.length - 1 ? 'bg-accent' : 'bg-border')} />
                  <div className="flex-1">
                    <p className="text-xs font-medium">{sh.status.replace(/_/g, ' ')}</p>
                    <p className="text-[10px] text-muted-foreground">
                      {new Date(sh.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
