import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLanguage } from '@/i18n/LanguageContext';
import { useAuth } from '@/hooks/useAuth';
import { supabase } from '@/integrations/supabase/client';
import { riderEarning } from '@/lib/financial';
import { arrivalMessage } from '@/lib/geofence';
import { recordRiderLocation, arrivePickup, arriveDestination, completeDelivery } from '@/lib/riderArrival';

import { BottomNav, driverNavItems } from '@/components/BottomNav';
import { GoogleMapView } from '@/components/GoogleMap';

import { NotificationBell } from '@/components/NotificationBell';
import { ChatSheet } from '@/components/ChatSheet';
import { Button } from '@/components/ui/button';
import { sendOrderStatusNotification } from '@/hooks/useNotifications';
import { unlockAudio, playOrderNotification } from '@/lib/orderSound';
import { MapPin, Bike, Wallet, Package, Star, Lock, Phone, Navigation, Banknote, MessageCircle } from 'lucide-react';

// Numeric-only order ID: first 8 hex chars of UUID parsed as int % 100000000, zero-padded
const numericId = (id: string) => {
  const hex = id.replace(/-/g, '').slice(0, 8);
  return (parseInt(hex, 16) % 100000000).toString().padStart(8, '0');
};
const supportWhatsApp = (orderId: string) =>
  `https://wa.me/201055330021?text=${encodeURIComponent(`Support needed for Order #${numericId(orderId)}`)}`;

import { motion, AnimatePresence } from 'framer-motion';
import { cn } from '@/lib/utils';
import { toast } from 'sonner';

/** Opens Google Maps app → Apple Maps → web browser as fallback */
function openNativeMaps(lat: number, lng: number) {
  const googleMapsApp = `comgooglemaps://?daddr=${lat},${lng}&directionsmode=driving`;
  const appleMaps = `maps://?daddr=${lat},${lng}&dirflg=d`;
  const googleMapsWeb = `https://www.google.com/maps/dir/?api=1&destination=${lat},${lng}&travelmode=driving`;

  // Try Google Maps app (comgooglemaps://) — _system tells Capacitor to use the OS handler
  const link = document.createElement('a');
  link.href = googleMapsApp;
  link.target = '_system';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);

  // Fallback: if still visible after 800ms, Google Maps isn't installed → try Apple Maps
  const start = Date.now();
  setTimeout(() => {
    if (document.visibilityState !== 'hidden' && Date.now() - start < 1500) {
      window.open(appleMaps, '_system');
      setTimeout(() => {
        if (document.visibilityState !== 'hidden') {
          window.open(googleMapsWeb, '_system');
        }
      }, 500);
    }
  }, 800);
}

export default function DriverDashboard() {
  const { t, lang } = useLanguage();
  const { user, loading: authLoading } = useAuth();
  const navigate = useNavigate();
  const [driverStatus, setDriverStatus] = useState<'offline' | 'online' | 'on_delivery' | 'on_break'>('offline');
  const [driverProfile, setDriverProfile] = useState<any>(null);
  const [pendingRequests, setPendingRequests] = useState<any[]>([]);
  const [activeDelivery, setActiveDelivery] = useState<any>(null);
  const [storeProfile, setStoreProfile] = useState<any>(null);
  const [gateLoading, setGateLoading] = useState(true);
  const [showOtpDialog, setShowOtpDialog] = useState(false);
  const [otpInput, setOtpInput] = useState('');
  const [otpError, setOtpError] = useState('');
  const [otpVerifying, setOtpVerifying] = useState(false);
  const [geofenceChecking, setGeofenceChecking] = useState(false);
  const prevPendingCountRef = useRef(0);

  // Play sound when new orders arrive while driver is online
  useEffect(() => {
    if (pendingRequests.length > prevPendingCountRef.current) {
      playOrderNotification();
    }
    prevPendingCountRef.current = pendingRequests.length;
  }, [pendingRequests]);

  useEffect(() => {
    if (!user) return;
    const check = async () => {
      const { data: profile } = await supabase.from('driver_profiles')
        .select('*').eq('user_id', user.id).maybeSingle();
      if (!profile || !profile.onboarding_completed) {
        navigate('/driver/onboarding', { replace: true }); return;
      }
      if (profile.approval_status !== 'approved') {
        navigate('/driver/status', { replace: true }); return;
      }
      const { data: payout } = await supabase.from('driver_payout_methods')
        .select('id').eq('driver_user_id', user.id).maybeSingle();
      if (!payout) {
        navigate('/driver/payout', { replace: true }); return;
      }
      setDriverProfile(profile);
      setDriverStatus((profile.driver_status || (profile.is_online ? 'online' : 'offline')) as any);
      setGateLoading(false);
    };
    check();
  }, [user, authLoading, navigate]);

  // Fetch active delivery + store info
  useEffect(() => {
    if (!user || gateLoading) return;
    // Use backend-enforced safe view: excludes customer_phone and exact dropoff
    // coordinates before OTP verification (status < picked_up).
    supabase.rpc('get_active_delivery_safe')
      .then(async ({ data: rpcData }) => {
        const data = (rpcData as { ok?: boolean; delivery?: any } | null)?.delivery ?? null;
        if (data) {
          setActiveDelivery(data);
          setDriverStatus('on_delivery');
          const { data: sp } = await supabase.from('store_profiles')
            .select('store_name, phone').eq('user_id', data.store_user_id).maybeSingle();
          if (sp) setStoreProfile(sp);
        }
      });
  }, [user, gateLoading]);

  // Realtime listener for active delivery status changes (cancellation, reassignment)
  useEffect(() => {
    if (!activeDelivery || !user) return;
    const channel = supabase
      .channel(`active-delivery-${activeDelivery.id}`)
      .on('postgres_changes', {
        event: 'UPDATE', schema: 'public', table: 'deliveries',
        filter: `id=eq.${activeDelivery.id}`
      }, (payload: any) => {
        const updated = payload.new;
        if (updated.status === 'cancelled') {
          // Order cancelled — reset driver to online in both local state and DB
          setActiveDelivery(null);
          setStoreProfile(null);
          setDriverStatus('online');
          supabase.from('driver_profiles').update({
            driver_status: 'online',
            is_online: true,
          }).eq('user_id', user.id);
          toast.error(t.cancellation?.storeCancelledBody || 'The store cancelled the order.');
        } else if (updated.driver_user_id !== user.id) {
          // Delivery was reassigned to another driver — treat as unassignment
          setActiveDelivery(null);
          setStoreProfile(null);
          setDriverStatus('online');
          supabase.from('driver_profiles').update({
            driver_status: 'online',
            is_online: true,
          }).eq('user_id', user.id);
          toast(lang === 'ar' ? 'تمت إعادة تعيين الطلب' : 'Order was reassigned.');
        } else {
          setActiveDelivery(updated);
        }
      })
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [activeDelivery?.id, user?.id]);

  // Realtime delivery requests
  useEffect(() => {
    if (driverStatus !== 'online' || !user || !driverProfile) return;
    const fetchPending = async () => {
      // Use server-side safe offer function: excludes customer_phone,
      // exact dropoff coordinates, and private notes before acceptance.
      const { data } = await supabase.rpc('get_delivery_offers');
      if (data) {
        const filtered = (data as any[]).filter(
          (d) => d.vehicle_type === driverProfile.vehicle_type
        );
        setPendingRequests(filtered);
      }
    };
    fetchPending();
    const channel = supabase
      .channel('driver-requests')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'deliveries' }, () => { fetchPending(); })
      .subscribe();
    return () => { supabase.removeChannel(channel); };
  }, [driverStatus, user, driverProfile]);

  // Location tracking while online/on delivery
  useEffect(() => {
    if (!user || (driverStatus !== 'online' && driverStatus !== 'on_delivery')) return;
    const watchId = navigator.geolocation.watchPosition(async (pos) => {
      await supabase.from('driver_profiles').update({
        current_lat: pos.coords.latitude,
        current_lng: pos.coords.longitude,
        last_active_at: new Date().toISOString(),
      }).eq('user_id', user.id);

      if (activeDelivery) {
        await supabase.from('driver_locations').insert({
          driver_user_id: user.id,
          delivery_id: activeDelivery.id,
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
        });
      }
    }, () => {}, { enableHighAccuracy: true, maximumAge: 10000 });
    return () => navigator.geolocation.clearWatch(watchId);
  }, [user, driverStatus, activeDelivery]);

  const isTrialExpired = driverProfile && driverProfile.trial_deliveries_completed >= 10;
  const isBalanceLocked = isTrialExpired && driverProfile.balance <= 0;

  const changeStatus = async (newStatus: 'online' | 'offline' | 'on_break') => {
    if (!user || !driverProfile) return;
    if (isBalanceLocked && newStatus === 'online') {
      toast.error(t.driver.balanceLocked);
      return;
    }
    // Unlock audio context on user gesture so sounds work on iOS
    if (newStatus === 'online') unlockAudio();
    const isOnline = newStatus === 'online';
    await supabase.from('driver_profiles').update({
      is_online: isOnline,
      driver_status: newStatus,
    }).eq('user_id', user.id);
    setDriverStatus(newStatus);
  };

  const acceptDelivery = async (deliveryId: string) => {
    if (!user) return;
    const req = pendingRequests.find(r => r.id === deliveryId);
    if (!req) return;

    // Fetch store profile first so it's ready when the card appears
    const { data: sp } = await supabase.from('store_profiles')
      .select('store_name, phone').eq('user_id', req.store_user_id).maybeSingle();
    if (sp) setStoreProfile(sp);

    // Optimistic update — show accepted state immediately, no flash
    const optimistic = { ...req, driver_user_id: user.id, status: 'driver_accepted', accepted_at: new Date().toISOString() };
    setPendingRequests([]);
    setActiveDelivery(optimistic);
    setDriverStatus('on_delivery');

    // Atomic acceptance: FOR UPDATE lock + one-active-order guard in DB
    const { data: acceptResult, error } = await supabase.rpc('accept_delivery_atomic', {
      p_delivery_id: deliveryId,
    });

    if (error || (acceptResult as { error?: string })?.error) {
      // Revert — order was already taken by another driver or one-active-order violated
      setActiveDelivery(null);
      setStoreProfile(null);
      setDriverStatus('online');
      setPendingRequests(prev => [...prev, req]);
      const msg = (acceptResult as { error?: string })?.error || t.driver?.orderTaken || 'Order not available. Try another.';
      toast.error(msg);
      return;
    }

    await supabase.from('driver_profiles').update({ driver_status: 'on_delivery' }).eq('user_id', user.id);
    await sendOrderStatusNotification(optimistic, 'driver_accepted', t.cancellation);
    toast.success(t.delivery.accepted);
  };

  const submitPickupOtp = async () => {
    if (!activeDelivery || !user) return;
    const code = otpInput.trim();
    if (code.length !== 6) { setOtpError(lang === 'ar' ? 'الكود 6 أرقام' : 'Enter the 6-digit code'); return; }
    setOtpVerifying(true);
    setOtpError('');
    const { data, error } = await supabase.rpc('verify_pickup_otp', {
      p_delivery_id: activeDelivery.id,
      p_otp_code: code,
    });
    setOtpVerifying(false);
    if (error || data !== 'ok') {
      const msg: Record<string, string> = {
        wrong_code: lang === 'ar' ? 'كود خاطئ' : 'Wrong code — ask the store again',
        expired:    lang === 'ar' ? 'انتهت صلاحية الكود' : 'Code expired — a new one was sent to the store',
        locked:     lang === 'ar' ? 'تم تأمين الكود بسبب كثرة المحاولات' : 'Too many wrong attempts — contact support',
        not_found:  lang === 'ar' ? 'لا يوجد كود نشط' : 'No active code — ask the store',
      };
      setOtpError(msg[data as string] || (lang === 'ar' ? 'خطأ' : 'Verification failed'));
      return;
    }
    // RPC advanced status to picked_up; realtime will update activeDelivery
    setShowOtpDialog(false);
    setOtpInput('');
    setOtpError('');
    await sendOrderStatusNotification({ ...activeDelivery, status: 'picked_up' }, 'picked_up', t.cancellation);
    toast.success(lang === 'ar' ? 'تم تأكيد الاستلام' : 'Pickup confirmed');
  };

  /** Returns metres between two lat/lng points (Haversine) */
  function haversineM(lat1: number, lng1: number, lat2: number, lng2: number) {
    const R = 6371e3;
    const φ1 = lat1 * Math.PI / 180, φ2 = lat2 * Math.PI / 180;
    const Δφ = (lat2 - lat1) * Math.PI / 180;
    const Δλ = (lng2 - lng1) * Math.PI / 180;
    const a = Math.sin(Δφ/2)**2 + Math.cos(φ1)*Math.cos(φ2)*Math.sin(Δλ/2)**2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  }

  /**
   * Geofence-gated arrival: returns true if driver is close enough,
   * or shows a toast and returns false.
   * targetLat/Lng: the target location (store or dropoff)
   * label: 'store' or 'dropoff' for the toast message
   */
  async function checkGeofenceArrival(
    targetLat: number, targetLng: number, label: 'store' | 'dropoff'
  ): Promise<{ ok: boolean; lat?: number; lng?: number; accuracy?: number }> {
    const placeAr = label === 'store' ? 'المتجر' : 'موقع التوصيل';
    const placeEn = label === 'store' ? 'the Store' : 'the drop-off point';

    return new Promise((resolve) => {
      if (!navigator.geolocation) {
        // GPS API not available — fail closed, do not allow bypass
        toast.error(
          lang === 'ar'
            ? `لا يمكن الوصول إلى GPS. يجب تفعيل الموقع للمتابعة.`
            : `GPS is not available. Location must be enabled to continue.`
        );
        resolve({ ok: false });
        return;
      }

      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const acc = pos.coords.accuracy ?? 999;

          // Reject extremely poor accuracy (>300m reported error) — likely indoor
          // or spoofed location; cannot reliably verify proximity.
          if (acc > 300) {
            toast.error(
              lang === 'ar'
                ? `دقة GPS منخفضة جداً (${Math.round(acc)} م). تحرّك إلى مكان مكشوف وحاول مرة أخرى.`
                : `GPS accuracy too low (${Math.round(acc)} m). Move to an open area and try again.`
            );
            resolve({ ok: false });
            return;
          }

          const dist = haversineM(pos.coords.latitude, pos.coords.longitude, targetLat, targetLng);
          // Allow 100m normally, 200m when GPS accuracy is poor (50–300m reported error)
          const radius = acc > 50 ? 200 : 100;

          if (dist <= radius) {
            resolve({ ok: true, lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: acc });
          } else {
            toast.error(
              lang === 'ar'
                ? `يجب أن تكون بالقرب من ${placeAr} (على بعد ${Math.round(dist)} م)`
                : `You must be near ${placeEn} (${Math.round(dist)} m away)`
            );
            resolve({ ok: false });
          }
        },
        (err) => {
          // GPS error — fail closed. Never auto-pass a geofence on GPS failure.
          let msgAr = `تعذّر تحديد موقعك. يجب تفعيل الموقع للمتابعة.`;
          let msgEn = `Could not determine your location. Enable location access to continue.`;
          if (err.code === 1) {
            msgAr = `تم رفض إذن الموقع. افتح الإعدادات وأعطِ التطبيق صلاحية الوصول إلى موقعك.`;
            msgEn = `Location permission denied. Open Settings and allow location access for this app.`;
          } else if (err.code === 3) {
            msgAr = `انتهت مهلة تحديد الموقع. تأكد من تفعيل GPS وحاول مرة أخرى.`;
            msgEn = `Location timed out. Ensure GPS is enabled and try again.`;
          }
          toast.error(lang === 'ar' ? msgAr : msgEn);
          resolve({ ok: false });
        },
        // maximumAge: 5s — reject stale cached location for critical arrival checks
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 5000 }
      );
    });
  }

  /**
   * Acquire a device GPS fix and push it to the backend via record_rider_location.
   * The server timestamps and stores it; the arrival RPCs then read this server
   * record. Returns false (with a toast) on GPS failure or backend rejection.
   * This is the authenticated location-submission step — it does NOT authorize
   * the transition; the arrival RPC does.
   */
  const acquireAndRecordLocation = async (deliveryId: string): Promise<boolean> => {
    if (!navigator.geolocation) {
      toast.error(lang === 'ar' ? 'لا يمكن الوصول إلى GPS — فعّل الموقع' : 'GPS unavailable — enable location');
      return false;
    }
    const pos = await new Promise<GeolocationPosition | null>((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (p) => resolve(p),
        () => resolve(null),
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 3000 },
      );
    });
    if (!pos) {
      toast.error(lang === 'ar' ? 'تعذّر تحديد موقعك — فعّل الموقع وحاول مجدداً' : 'Could not get your location — enable GPS and retry');
      return false;
    }
    const { data: res, error } = await recordRiderLocation(supabase, {
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      accuracy: pos.coords.accuracy ?? null,
      deliveryId,
    });
    if (error || res?.ok === false) {
      toast.error(arrivalMessage(res?.error || 'no_location', lang === 'ar' ? 'ar' : 'en'));
      return false;
    }
    return true;
  };

  // Backend-authoritative transitions. The client records its location, then calls
  // the secured RPC, which re-validates proximity from the server-recorded fix and
  // performs the state change. The client never writes arriving_pickup/en_route/
  // delivered directly (RLS now blocks those writes).
  const updateDeliveryStatus = async (newStatus: string) => {
    if (!activeDelivery || !user || !driverProfile) return;
    const deliveryId = activeDelivery.id;

    // ── Pickup arrival ────────────────────────────────────────────────────────
    if (newStatus === 'arriving_pickup') {
      setGeofenceChecking(true);
      // Client geofence as early visual feedback only (does not authorize).
      if (activeDelivery.pickup_lat && activeDelivery.pickup_lng) {
        await checkGeofenceArrival(activeDelivery.pickup_lat, activeDelivery.pickup_lng, 'store');
      }
      if (!(await acquireAndRecordLocation(deliveryId))) { setGeofenceChecking(false); return; }
      const { data: res, error } = await arrivePickup(supabase, deliveryId);
      setGeofenceChecking(false);
      if (error || res?.ok === false) {
        toast.error(arrivalMessage(res?.reason || 'no_location', lang === 'ar' ? 'ar' : 'en'));
        return;
      }
      playOrderNotification();
      setActiveDelivery((prev: any) => prev ? { ...prev, status: 'arriving_pickup' } : prev);
      await sendOrderStatusNotification({ ...activeDelivery, status: 'arriving_pickup' }, 'arriving_pickup', t.cancellation);
      return;
    }

    // ── Destination arrival (picked_up → en_route) ─────────────────────────────
    if (newStatus === 'en_route') {
      setGeofenceChecking(true);
      if (activeDelivery.dropoff_lat && activeDelivery.dropoff_lng) {
        await checkGeofenceArrival(activeDelivery.dropoff_lat, activeDelivery.dropoff_lng, 'dropoff');
      }
      if (!(await acquireAndRecordLocation(deliveryId))) { setGeofenceChecking(false); return; }
      const { data: res, error } = await arriveDestination(supabase, deliveryId);
      setGeofenceChecking(false);
      if (error || res?.ok === false) {
        toast.error(arrivalMessage(res?.reason || 'no_location', lang === 'ar' ? 'ar' : 'en'));
        return;
      }
      setActiveDelivery((prev: any) => prev ? { ...prev, status: 'en_route' } : prev);
      await sendOrderStatusNotification({ ...activeDelivery, status: 'en_route' }, 'en_route', t.cancellation);
      return;
    }

    // ── Completion (en_route → delivered) ──────────────────────────────────────
    // Gated by the backend: en_route is only reachable via the geofence-validated
    // rider_arrive_destination RPC. We also record a final location fix for evidence.
    if (newStatus === 'delivered') {
      setGeofenceChecking(true);
      await acquireAndRecordLocation(deliveryId); // best-effort evidence; completion guard is en_route
      const { data: result, error: completeError } = await completeDelivery(supabase, deliveryId);
      setGeofenceChecking(false);
      if (completeError || result?.ok === false) {
        const msg = (lang === 'ar' ? result?.error_ar : null)
          || (lang === 'ar' ? 'تعذّر إكمال الطلب' : 'Could not complete delivery. Please try again.');
        toast.error(msg);
        return;
      }

      // Refresh Rider profile from DB — never calculate balance client-side
      const { data: freshProfile } = await supabase
        .from('driver_profiles')
        .select('balance, trial_deliveries_completed, total_deliveries, driver_status, is_online')
        .eq('user_id', user.id)
        .single();
      if (freshProfile) {
        setDriverProfile((prev: any) => ({ ...prev, ...freshProfile }));
      }

      setActiveDelivery(null);
      setStoreProfile(null);
      setDriverStatus('online');
      toast.success(t.delivery.delivered);
      await sendOrderStatusNotification(activeDelivery, newStatus, t.cancellation);
      return;
    }
  };

  const statusActions: Record<string, { label: string; next: string }> = {
    driver_accepted: { label: t.driver.arrivedPickup, next: 'arriving_pickup' },
    arriving_pickup: { label: t.driver.pickedUp, next: 'picked_up' },
    picked_up: { label: t.driver.arrivedDropoff, next: 'en_route' },
    en_route: { label: t.driver.delivered, next: 'delivered' },
  };

  if (gateLoading) {
    return (
      <div className="min-h-[100dvh] flex items-center justify-center bg-background">
        <div className="animate-pulse-dot w-4 h-4 rounded-full bg-accent" />
      </div>
    );
  }

  const trialRemaining = driverProfile ? Math.max(0, 10 - driverProfile.trial_deliveries_completed) : 10;

  const statusColors: Record<string, string> = {
    online: 'text-accent',
    offline: 'text-muted-foreground',
    on_delivery: 'text-primary',
    on_break: 'text-warning',
  };

  const statusLabels: Record<string, string> = {
    online: t.driverStatus?.online || 'Online',
    offline: t.driverStatus?.offline || 'Offline',
    on_delivery: t.driverStatus?.onDelivery || 'On Delivery',
    on_break: t.driverStatus?.onBreak || 'Taking a Break',
  };

  return (
    <div className="min-h-[100dvh] bg-background pb-nav safe-top flex flex-col">
      <div className="px-5 pt-6 pb-3 flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold">{t.app.name}</h1>
          <p className={cn('text-xs font-semibold', statusColors[driverStatus])}>
            {statusLabels[driverStatus]}
          </p>
        </div>
        <NotificationBell />
      </div>

      {/* Stats Row */}
      {driverProfile && (
        <div className="px-5 mb-4 grid grid-cols-4 gap-2">
          {[
            { icon: Package, label: t.driver.totalDeliveries, value: driverProfile.total_deliveries || 0 },
            { icon: Star, label: t.driver.trialRemaining, value: `${trialRemaining}/10` },
            { icon: Wallet, label: t.driver.balance, value: `${driverProfile.balance}` },
            { icon: Star, label: t.admin.driverRating, value: driverProfile.rating?.toFixed(1) || '5.0' },
          ].map(({ icon: Icon, label, value }) => (
            <div key={label} className="bg-card rounded-xl p-2.5 border border-border text-center">
              <Icon className="w-4 h-4 mx-auto mb-1 text-muted-foreground" />
              <p className="text-lg font-bold">{value}</p>
              <p className="text-[9px] text-muted-foreground leading-tight">{label}</p>
            </div>
          ))}
        </div>
      )}

      {/* Balance Locked Banner */}
      {isBalanceLocked && (
        <div className="mx-5 mb-4 bg-destructive/10 border border-destructive/30 rounded-xl p-4 space-y-3">
          <div className="flex items-center gap-3">
            <Lock className="w-5 h-5 text-destructive flex-shrink-0" />
            <div>
              <p className="text-sm font-semibold">{t.driver.trialComplete}</p>
              <p className="text-xs text-muted-foreground">{t.driver.balanceLocked}</p>
            </div>
          </div>
          <Button onClick={() => navigate('/driver/wallet')} className="w-full h-10 font-bold rounded-xl text-sm">
            {t.driver.topUp}
          </Button>
        </div>
      )}

      {/* ── PENDING ORDER CARDS (shown above map when orders available) ── */}
      <AnimatePresence>
        {!activeDelivery && driverStatus === 'online' && pendingRequests.length > 0 && (
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            className="px-4 mb-3"
          >
            <p className="text-xs font-bold text-accent uppercase tracking-widest mb-2 flex items-center gap-1.5">
              <Bike className="w-3.5 h-3.5" />
              {pendingRequests.length} {pendingRequests.length === 1
                ? (lang === 'ar' ? 'طلب جديد' : 'New Order')
                : (lang === 'ar' ? 'طلبات جديدة' : 'New Orders')}
            </p>

            <div className="space-y-4 max-h-[58vh] overflow-y-auto pb-1">
              {pendingRequests.map((req) => (
                <motion.div
                  key={req.id}
                  initial={{ opacity: 0, scale: 0.97 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={{ opacity: 0, scale: 0.97 }}
                  className="bg-card rounded-3xl border-2 border-accent/25 shadow-md overflow-hidden"
                >
                  {/* Header strip */}
                  <div className="flex items-center justify-between px-4 py-2.5 bg-accent/8 border-b border-accent/15">
                    <span className="text-[11px] font-mono font-bold text-accent tracking-widest">#{numericId(req.id)}</span>
                    <span className={cn(
                      'text-xs font-black px-3 py-0.5 rounded-full',
                      req.cash_amount > 0
                        ? 'bg-warning/20 text-warning'
                        : 'bg-primary/15 text-primary'
                    )}>
                      {req.cash_amount > 0
                        ? (lang === 'ar' ? '💵 كاش' : '💵 CASH')
                        : (lang === 'ar' ? '💳 أونلاين' : '💳 ONLINE')}
                    </span>
                  </div>

                  {/* Addresses */}
                  <div className="px-4 pt-3 pb-2 space-y-3">
                    <div className="flex items-start gap-3">
                      <div className="w-3 h-3 rounded-full bg-accent shrink-0 mt-1" />
                      <div>
                        <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider mb-0.5">
                          {lang === 'ar' ? 'الاستلام' : 'Pickup'}
                        </p>
                        <p className="text-sm font-semibold leading-snug">{req.pickup_address}</p>
                      </div>
                    </div>
                    <div className="flex items-start gap-3">
                      <div className="w-3 h-3 rounded-full bg-destructive shrink-0 mt-1" />
                      <div>
                        <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider mb-0.5">
                          {lang === 'ar' ? 'منطقة التوصيل' : 'Dropoff Area'}
                        </p>
                        <p className="text-sm font-semibold leading-snug">{(req as any).dropoff_area || '—'}</p>
                      </div>
                    </div>
                  </div>

                  {/* Money row */}
                  <div className="mx-4 border-t border-border my-1" />
                  <div className="px-4 py-3 flex gap-3">
                    {req.cash_amount > 0 && (
                      <div className="flex-1 bg-warning/10 rounded-2xl p-3 text-center border border-warning/20">
                        <p className="text-[10px] font-bold text-warning uppercase tracking-wide mb-0.5">
                          {lang === 'ar' ? 'تحصيل كاش' : 'Cash to Collect'}
                        </p>
                        <p className="text-2xl font-black text-warning leading-none">{req.cash_amount}</p>
                        <p className="text-xs text-warning font-semibold">{t.common.egp}</p>
                      </div>
                    )}
                    <div className="flex-1 bg-primary/10 rounded-2xl p-3 text-center border border-primary/20">
                      <p className="text-[10px] font-bold text-primary uppercase tracking-wide mb-0.5">
                        {lang === 'ar' ? 'ربحك' : 'Your Profit'}
                      </p>
                      <p className="text-2xl font-black text-primary leading-none">
                        {riderEarning(req)}
                      </p>
                      <p className="text-xs text-primary font-semibold">{t.common.egp}</p>
                    </div>
                  </div>

                  {req.notes && (
                    <p className="px-4 pb-2 text-xs text-muted-foreground">{req.notes}</p>
                  )}

                  {/* Accept / Reject */}
                  <div className="px-4 pb-4 flex gap-3">
                    <Button
                      variant="outline"
                      className="flex-1 h-13 font-bold rounded-2xl text-destructive border-destructive/30 hover:bg-destructive/5"
                      onClick={() => setPendingRequests(prev => prev.filter(r => r.id !== req.id))}
                    >
                      {lang === 'ar' ? 'رفض' : t.driver.reject}
                    </Button>
                    <Button
                      className="flex-1 h-13 font-black rounded-2xl bg-accent hover:bg-accent/90 text-accent-foreground text-base"
                      onClick={() => acceptDelivery(req.id)}
                    >
                      {lang === 'ar' ? 'قبول الطلب' : 'Accept'}
                    </Button>
                  </div>
                </motion.div>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── ACTIVE DELIVERY CARD (above map) ── */}
      <AnimatePresence>
        {activeDelivery && (
          <motion.div
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            className="mx-4 mb-3 bg-card rounded-3xl border-2 border-primary/25 shadow-md overflow-hidden"
          >
            {/* Header strip */}
            <div className="flex items-center justify-between px-4 py-2.5 bg-primary/8 border-b border-primary/15">
              <span className="text-[11px] font-mono font-bold text-primary tracking-widest">#{numericId(activeDelivery.id)}</span>
              <span className={cn(
                'text-xs font-black px-3 py-0.5 rounded-full',
                activeDelivery.cash_amount > 0
                  ? 'bg-warning/20 text-warning'
                  : 'bg-primary/15 text-primary'
              )}>
                {activeDelivery.cash_amount > 0
                  ? (lang === 'ar' ? '💵 كاش' : '💵 CASH')
                  : (lang === 'ar' ? '💳 أونلاين' : '💳 ONLINE')}
              </span>
            </div>

            <div className="p-4 space-y-3">
              {/* Addresses */}
              <div className="space-y-2">
                <div className="flex items-start gap-3">
                  <div className="w-3 h-3 rounded-full bg-accent shrink-0 mt-1" />
                  <div>
                    <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider mb-0.5">
                      {lang === 'ar' ? 'الاستلام' : 'Pickup'}
                    </p>
                    <p className="text-sm font-semibold leading-snug">{activeDelivery.pickup_address}</p>
                  </div>
                </div>
                <div className="flex items-start gap-3">
                  <div className="w-3 h-3 rounded-full bg-destructive shrink-0 mt-1" />
                  <div>
                    <p className="text-[10px] font-bold text-muted-foreground uppercase tracking-wider mb-0.5">
                      {lang === 'ar' ? 'التوصيل' : 'Dropoff'}
                    </p>
                    <p className="text-sm font-semibold leading-snug">{activeDelivery.dropoff_address}</p>
                  </div>
                </div>
              </div>

              {/* Money row */}
              <div className="flex gap-3">
                {activeDelivery.cash_amount > 0 && (
                  <div className="flex-1 bg-warning/10 rounded-2xl p-3 text-center border border-warning/20">
                    <p className="text-[10px] font-bold text-warning uppercase tracking-wide mb-0.5">
                      {lang === 'ar' ? 'تحصيل كاش' : 'Collect Cash'}
                    </p>
                    <p className="text-xl font-black text-warning leading-none">{activeDelivery.cash_amount}</p>
                    <p className="text-xs text-warning font-semibold">{t.common.egp}</p>
                  </div>
                )}
                <div className="flex-1 bg-primary/10 rounded-2xl p-3 text-center border border-primary/20">
                  <p className="text-[10px] font-bold text-primary uppercase tracking-wide mb-0.5">
                    {lang === 'ar' ? 'ربحك' : 'Your Profit'}
                  </p>
                  <p className="text-xl font-black text-primary leading-none">
                    {riderEarning(activeDelivery)}
                  </p>
                  <p className="text-xs text-primary font-semibold">{t.common.egp}</p>
                </div>
              </div>

              {activeDelivery.notes && (
                <p className="text-xs text-muted-foreground bg-secondary rounded-xl px-3 py-2">{activeDelivery.notes}</p>
              )}

              {/* Store contact — always visible once order accepted */}
              {storeProfile && (
                <div className="flex items-center gap-2 border-t border-border pt-2">
                  <div className="flex-1 min-w-0">
                    <p className="text-[10px] text-muted-foreground">{lang === 'ar' ? 'المتجر' : 'Store'}</p>
                    <p className="text-xs font-semibold truncate">{storeProfile.store_name}</p>
                    {storeProfile.phone && <p className="text-[10px] text-muted-foreground">{storeProfile.phone}</p>}
                  </div>
                  {storeProfile.phone && (
                    <a href={`tel:${storeProfile.phone}`}>
                      <Button size="icon" variant="outline" className="rounded-full h-9 w-9 shrink-0">
                        <Phone className="w-4 h-4" />
                      </Button>
                    </a>
                  )}
                  <ChatSheet deliveryId={activeDelivery.id} otherUserName={storeProfile.store_name} />
                </div>
              )}

              {/* Customer contact — only visible after picked up */}
              {activeDelivery.customer_phone && ['picked_up', 'en_route'].includes(activeDelivery.status) && (
                <div className="flex items-center gap-2 border-t border-border pt-2">
                  <div className="flex-1 min-w-0">
                    <p className="text-[10px] text-muted-foreground">{lang === 'ar' ? 'العميل' : 'Customer'}</p>
                    <p className="text-xs font-semibold">{activeDelivery.customer_phone}</p>
                  </div>
                  <a href={`tel:${activeDelivery.customer_phone}`}>
                    <Button size="icon" variant="outline" className="rounded-full h-9 w-9 shrink-0">
                      <Phone className="w-4 h-4" />
                    </Button>
                  </a>
                </div>
              )}

              {/* Navigate buttons */}
              {['driver_accepted', 'arriving_pickup'].includes(activeDelivery.status) && activeDelivery.pickup_lat && (
                <Button
                  variant="outline"
                  className="w-full h-12 font-bold rounded-2xl gap-2 border-accent text-accent hover:bg-accent/10"
                  onClick={() => openNativeMaps(activeDelivery.pickup_lat, activeDelivery.pickup_lng)}
                >
                  <Navigation className="w-4 h-4" />
                  {lang === 'ar' ? 'اتجه للمتجر' : t.driver.navigateToStore}
                </Button>
              )}
              {['picked_up', 'en_route'].includes(activeDelivery.status) && activeDelivery.dropoff_lat && (
                <Button
                  variant="outline"
                  className="w-full h-12 font-bold rounded-2xl gap-2 border-primary text-primary hover:bg-primary/10"
                  onClick={() => openNativeMaps(activeDelivery.dropoff_lat, activeDelivery.dropoff_lng)}
                >
                  <Navigation className="w-4 h-4" />
                  {lang === 'ar' ? 'اتجه للعميل' : t.driver.navigateToCustomer}
                </Button>
              )}

              {/* Status action */}
              {statusActions[activeDelivery.status] && (
                <Button
                  onClick={() => {
                    if (activeDelivery.status === 'arriving_pickup') {
                      setShowOtpDialog(true);
                    } else {
                      updateDeliveryStatus(statusActions[activeDelivery.status].next);
                    }
                  }}
                  disabled={geofenceChecking}
                  className="w-full h-14 text-base font-black rounded-2xl"
                >
                  {geofenceChecking
                    ? (lang === 'ar' ? 'جارٍ تحديد الموقع…' : 'Checking location…')
                    : statusActions[activeDelivery.status].label}
                </Button>
              )}

              {/* Contact Support */}
              <a href={supportWhatsApp(activeDelivery.id)} target="_blank" rel="noopener noreferrer" className="block">
                <Button variant="outline" size="sm" className="w-full gap-2 rounded-2xl text-[#25D366] border-[#25D366] hover:bg-[#25D366]/10">
                  <MessageCircle className="w-3.5 h-3.5" />
                  {lang === 'ar' ? 'تواصل مع الدعم' : 'Contact Support'}
                </Button>
              </a>
            </div>
          </motion.div>
        )}
      </AnimatePresence>


      {/* Status Buttons */}
      {!activeDelivery && (
        <div className="px-5 mb-4 space-y-2">
          <div className="grid grid-cols-3 gap-2">
            {(['online', 'offline', 'on_break'] as const).map(s => (
              <motion.div key={s} whileTap={{ scale: 0.98 }}>
                <Button
                  onClick={() => changeStatus(s)}
                  disabled={isBalanceLocked && s === 'online'}
                  variant={driverStatus === s ? 'default' : 'outline'}
                  className={cn(
                    'w-full h-12 font-bold rounded-xl text-sm',
                    driverStatus === s && s === 'online' && 'bg-accent hover:bg-accent/90 text-accent-foreground',
                    driverStatus === s && s === 'on_break' && 'bg-warning hover:bg-warning/90 text-warning-foreground',
                  )}
                >
                  {statusLabels[s]}
                </Button>
              </motion.div>
            ))}
          </div>
        </div>
      )}

      {/* Pickup OTP dialog */}
      {showOtpDialog && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/50 backdrop-blur-sm pb-safe">
          <div className="w-full max-w-md bg-background rounded-t-3xl p-6 space-y-5">
            <div className="text-center space-y-1">
              <p className="text-lg font-black">{lang === 'ar' ? 'كود الاستلام' : 'Pickup Code'}</p>
              <p className="text-sm text-muted-foreground">
                {lang === 'ar' ? 'اطلب الكود المكون من 6 أرقام من المتجر' : 'Ask the store for the 6-digit code shown on their screen'}
              </p>
            </div>
            <input
              type="tel"
              inputMode="numeric"
              maxLength={6}
              value={otpInput}
              onChange={e => { setOtpInput(e.target.value.replace(/\D/g, '')); setOtpError(''); }}
              placeholder="000000"
              className="w-full h-16 text-center text-3xl font-black tracking-[0.5em] border-2 border-border rounded-2xl bg-background focus:outline-none focus:border-primary"
            />
            {otpError && <p className="text-sm text-destructive text-center font-medium">{otpError}</p>}
            <div className="flex gap-3">
              <Button
                variant="outline"
                className="flex-1 h-12 rounded-2xl"
                onClick={() => { setShowOtpDialog(false); setOtpInput(''); setOtpError(''); }}
                disabled={otpVerifying}
              >
                {lang === 'ar' ? 'إلغاء' : 'Cancel'}
              </Button>
              <Button
                className="flex-1 h-12 rounded-2xl font-bold"
                onClick={submitPickupOtp}
                disabled={otpVerifying || otpInput.length !== 6}
              >
                {otpVerifying ? '...' : (lang === 'ar' ? 'تأكيد' : 'Confirm')}
              </Button>
            </div>
          </div>
        </div>
      )}

      <BottomNav items={driverNavItems} />
    </div>
  );
}
