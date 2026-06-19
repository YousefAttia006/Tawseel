import { useSwipeBack } from '@/hooks/useSwipeBack';
import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, MapPin, Banknote, Phone, CreditCard, Loader2 } from 'lucide-react';
import { useLanguage } from '@/i18n/LanguageContext';
import { useAuth } from '@/hooks/useAuth';
import { supabase } from '@/integrations/supabase/client';
import { GoogleMapView } from '@/components/GoogleMap';
import { AddressPickerSheet } from '@/components/AddressPickerSheet';
import { DeliveryPriceBar } from '@/components/DeliveryPriceBar';
import { useDeliveryPrice } from '@/hooks/useDeliveryPrice';
import { usePaymentCard } from '@/hooks/usePaymentCard';
import { PaymobCheckoutModal } from '@/components/PaymobCheckoutModal';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Capacitor } from '@capacitor/core';
import PaymobNative from '@/lib/paymob-native';

import { toast } from 'sonner';
import { motion } from 'framer-motion';
import { cn } from '@/lib/utils';

interface LocationData {
  address: string;
  lat: number | null;
  lng: number | null;
}

export default function CreateDelivery() {
  const { t } = useLanguage();
  const { user, loading: authLoading } = useAuth();
  const navigate = useNavigate();
  useSwipeBack();
  const { hasCard, loading: cardLoading, refetch: refetchCard, startCardSave } = usePaymentCard();
  const [cardAdding, setCardAdding] = useState(false);
  // checkout: used for card-save gate (non-iOS native + web)
  const [checkout, setCheckout] = useState<{ intentId: string; checkoutUrl: string } | null>(null);
  // paymentCheckout: used for delivery payment (non-iOS native + web)
  const [paymentCheckout, setPaymentCheckout] = useState<{ intentId: string; checkoutUrl: string; deliveryId: string } | null>(null);


  const DRAFT_KEY = 'tawseel_create_delivery_draft';

  const loadDraft = () => {
    try {
      const raw = sessionStorage.getItem(DRAFT_KEY);
      if (!raw) return null;
      return JSON.parse(raw);
    } catch { return null; }
  };

  const saveDraft = (patch: Record<string, unknown>) => {
    try {
      const existing = loadDraft() || {};
      sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ ...existing, ...patch }));
    } catch {}
  };

  const clearDraft = () => {
    try { sessionStorage.removeItem(DRAFT_KEY); } catch {}
  };

  const draft = loadDraft();

  const [pickup, setPickupState] = useState<LocationData>(draft?.pickup ?? { address: '', lat: null, lng: null });
  const [dropoff, setDropoffState] = useState<LocationData>(draft?.dropoff ?? { address: '', lat: null, lng: null });
  const [dropoffText, setDropoffTextState] = useState<string>(draft?.dropoffText ?? '');
  const [notes] = useState('');
  const [isCash, setIsCashState] = useState<boolean>(draft?.isCash ?? false);
  const [cashAmount, setCashAmountState] = useState<string>(draft?.cashAmount ?? '');
  const [customerPhone, setCustomerPhoneState] = useState<string>(draft?.customerPhone ?? '');

  const [loading, setLoading] = useState(false);
  const [pickerOpen, setPickerOpen] = useState<'pickup' | 'dropoff' | null>(null);

  const setPickup = (v: LocationData) => { setPickupState(v); saveDraft({ pickup: v }); };
  const setDropoff = (v: LocationData, text?: string) => {
    setDropoffState(v);
    if (text !== undefined) { setDropoffTextState(text); saveDraft({ dropoff: v, dropoffText: text }); }
    else saveDraft({ dropoff: v });
  };
  const setDropoffText = (v: string) => { setDropoffTextState(v); saveDraft({ dropoffText: v }); };
  const setIsCash = (v: boolean) => { setIsCashState(v); saveDraft({ isCash: v }); };
  const setCashAmount = (v: string) => { setCashAmountState(v); saveDraft({ cashAmount: v }); };
  const setCustomerPhone = (v: string) => { setCustomerPhoneState(v); saveDraft({ customerPhone: v }); };

  // Auto-fill pickup from store profile
  useEffect(() => {
    if (!user) return;
    if (draft?.pickup?.address) return;
    supabase.from('store_profiles').select('address, lat, lng').eq('user_id', user.id).maybeSingle()
      .then(({ data }) => {
        if (data?.address) {
          setPickup({ address: data.address, lat: data.lat, lng: data.lng });
        }
      });
  }, [user]); // eslint-disable-line react-hooks/exhaustive-deps

  const pickupCoords = pickup.lat && pickup.lng ? { lat: pickup.lat, lng: pickup.lng } : null;
  const dropoffCoords = dropoff.lat && dropoff.lng ? { lat: dropoff.lat, lng: dropoff.lng } : null;
  const price = useDeliveryPrice(pickupCoords, dropoffCoords);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user) return;

    if (!customerPhone.trim()) {
      toast.error('Customer phone number is required');
      return;
    }
    if (!dropoff.address || !dropoff.lat || !dropoff.lng) {
      toast.error('Please select a dropoff location on the map');
      return;
    }
    if (!dropoffText.trim()) {
      toast.error('Please enter the written dropoff address');
      return;
    }
    if (!pickup.lat || !pickup.lng) {
      toast.error('Pickup location is required');
      return;
    }

    setLoading(true);
    let deliveryId: string | null = null;
    try {
      // STEP 1 — Create a fresh binding quote at submit time.
      // get_delivery_quote (in the hook) is for preview only and does not store.
      // create_delivery_quote stores an immutable 10-minute snapshot.
      // This ensures the price cannot be manipulated by the client.
      const { data: quoteData, error: quoteError } = await supabase.rpc('create_delivery_quote', {
        p_pickup_lat: pickup.lat,
        p_pickup_lng: pickup.lng,
        p_dest_lat:   dropoff.lat,
        p_dest_lng:   dropoff.lng,
      });

      if (quoteError || !quoteData) {
        throw new Error('Could not get a price quote. Please try again.');
      }

      const quote = quoteData as {
        ok: boolean;
        quote_id?: string;
        store_total_amount?: number;
        error_code?: string;
        error_ar?: string;
      };

      if (!quote.ok || !quote.quote_id || !quote.store_total_amount) {
        const code = quote.error_code ?? 'unknown';
        if (code === 'pickup_outside_supported_zone') {
          toast.error('Your pickup location is outside our delivery areas. Contact support to expand coverage.');
        } else if (code === 'distance_out_of_range') {
          toast.error('The destination is too far for this pickup area. Check available zones with support.');
        } else if (code === 'ambiguous_zone') {
          toast.error('Zone configuration issue — please contact support.');
        } else {
          toast.error('Could not calculate delivery price. Check pickup and dropoff locations.');
        }
        return;
      }

      const quoteId = quote.quote_id;
      const quotedAmount = quote.store_total_amount;

      // STEP 2 — Create the delivery row NOW, before opening the payment sheet.
      // Network is healthy here. After the native payment VC closes, iOS suspends
      // WKWebView's URLSession so any fetch() throws "TypeError: Load failed".
      // quote_id binds the delivery to the immutable pricing snapshot.
      // The DB trigger validates and consumes the quote, sets payout_amount from snapshot.
      const { data: newDelivery, error: deliveryError } = await supabase.from('deliveries').insert({
        store_user_id: user.id,
        pickup_address: pickup.address,
        pickup_lat: pickup.lat,
        pickup_lng: pickup.lng,
        dropoff_address: dropoff.address,
        dropoff_lat: dropoff.lat,
        dropoff_lng: dropoff.lng,
        notes: [
          customerPhone ? `Phone: ${customerPhone}` : null,
          dropoffText ? `Dropoff: ${dropoffText}` : null,
          notes || null,
        ].filter(Boolean).join(' | ') || null,
        customer_phone: customerPhone || null,
        vehicle_type: 'motorcycle' as const,
        cash_amount: isCash && cashAmount ? parseFloat(cashAmount) : 0,
        status: 'pending',
        dispatch_mode: 'standard',
        payout_amount: quotedAmount,  // overwritten by trigger from quote snapshot
        payment_status: 'unpaid',
        quote_id: quoteId,
      }).select('id').single();

      if (deliveryError || !newDelivery) throw deliveryError ?? new Error('Failed to create delivery');
      deliveryId = newDelivery.id;

      // STEP 3 — Create payment intent linked to the delivery.
      // Amount comes from the trusted quote, not from client calculation.
      const { data, error } = await supabase.functions.invoke('create-paymob-intent', {
        body: {
          intent_type: 'delivery_payment',
          amount_egp: quotedAmount,
          delivery_id: deliveryId,
          return_to: `/store/track/${deliveryId}`,
          native: Capacitor.isNativePlatform(),
        },
      });
      if (error || !data?.checkout_url) {
        throw new Error(data?.error || (error instanceof Error ? error.message : 'Failed to start payment'));
      }

      if (Capacitor.getPlatform() === 'ios') {
        // STEP 3 (iOS only) — Open the Paymob native SDK sheet.
        // The webhook (paymob-webhook) sets delivery status → finding_driver when payment
        // is confirmed server-side. If payment is rejected, delivery stays pending and
        // the track page shows the appropriate state.
        try {
          const result = await PaymobNative.pay({
            publicKey: data.public_key as string,
            clientSecret: data.client_secret as string,
            showSaveCard: false,
          });
          if (result?.status === 'rejected') {
            // Payment explicitly declined — delete the pending delivery and stop
            supabase.from('deliveries').delete().eq('id', deliveryId).then(() => {});
            toast.error(result.errorMessage || 'Payment was declined. Please try again.');
            return;
          }
        } catch (sdkErr) {
          console.warn('PaymobNative.pay threw:', sdkErr);
          // Don't delete delivery — charge may have gone through; webhook will confirm
        }

        // STEP 4 — Navigate immediately; no network calls needed.
        // TrackDelivery listens via realtime — status updates automatically when webhook fires.
        clearDraft();
        navigate(`/store/track/${deliveryId}`);
      } else {
        // Android native + Web — open Paymob checkout in Custom Tab (Android) or browser (web).
        // Payment confirmation comes from the webhook via realtime and DB polling in the modal.
        setPaymentCheckout({
          intentId: data.intent_id as string,
          checkoutUrl: data.checkout_url as string,
          deliveryId: deliveryId!,
        });
      }
    } catch (err: any) {
      // Clean up the delivery row if payment setup failed before the sheet opened
      if (deliveryId) {
        supabase.from('deliveries').delete().eq('id', deliveryId).then(() => {});
      }
      toast.error(err.message || t.common.error);
    } finally {
      setLoading(false);
    }
  };

  // Card gate
  if (!authLoading && !cardLoading && !hasCard) {
    return (
      <div className="min-h-[100dvh] bg-background safe-top flex flex-col">
        {checkout && (
          <PaymobCheckoutModal
            checkoutUrl={checkout.checkoutUrl}
            intentId={checkout.intentId}
            onSuccess={() => { setCheckout(null); refetchCard(); }}
            onError={(msg) => { setCheckout(null); toast.error(msg); }}
            onClose={() => setCheckout(null)}
          />
        )}
        <div className="px-5 pt-6 pb-3 flex items-center gap-3">
          <button onClick={() => navigate(-1)} className="icon-btn -ml-2">
            <ArrowLeft className="w-5 h-5" />
          </button>
          <h1 className="text-lg font-bold">{t.store.createDelivery}</h1>
        </div>
        <div className="flex-1 flex flex-col items-center justify-center px-6 gap-5 text-center">
          <div className="w-16 h-16 rounded-2xl bg-primary/10 flex items-center justify-center">
            <CreditCard className="w-8 h-8 text-primary" />
          </div>
          <div className="space-y-1">
            <h2 className="text-lg font-bold">Payment card required</h2>
            <p className="text-sm text-muted-foreground">
              Add a payment card before creating your first delivery. A 1 EGP verification charge will be made.
            </p>
          </div>
          <Button
            onClick={async () => {
              setCardAdding(true);
              try {
                const result = await startCardSave('/store/create');
                if (Capacitor.getPlatform() === 'ios') {
                  // iOS native — Paymob SDK sheet
                  const pay = await PaymobNative.pay({
                    publicKey: result.publicKey,
                    clientSecret: result.clientSecret,
                    showSaveCard: true,
                    saveCardDefault: true,
                  });
                  if (pay.status === 'successful') {
                    // Poll briefly for TOKEN webhook to save card in DB
                    for (let i = 0; i < 10; i++) {
                      await new Promise(r => setTimeout(r, 1000));
                      await refetchCard();
                      const { data: c } = await supabase.from('payment_cards').select('id').eq('user_id', user!.id).eq('is_default', true).maybeSingle();
                      if (c) break;
                    }
                    await refetchCard();
                    toast.success('Card saved successfully!');
                  } else {
                    toast.error(pay.errorMessage || 'Card could not be saved. Please try again.');
                  }
                } else {
                  // Android native + Web — browser checkout (Custom Tab on Android)
                  setCheckout(result);
                }
              } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : 'Could not start checkout';
                toast.error(msg);
              } finally {
                setCardAdding(false);
              }
            }}
            disabled={cardAdding}
            className="w-full h-12 rounded-xl font-bold"
          >
            {cardAdding ? <Loader2 className="w-5 h-5 animate-spin" /> : 'Add payment card'}
          </Button>
        </div>
      </div>
    );
  }

  // canSubmit: require a valid server quote (finalPrice set, not out-of-zone).
  // The actual binding quote is fetched fresh at submit time (create_delivery_quote).
  const canSubmit = !loading
    && !!pickup.address
    && !!dropoff.address
    && !!dropoff.lat
    && !!dropoff.lng
    && !!dropoffText.trim()
    && !!customerPhone.trim()
    && !!price.finalPrice
    && !price.outOfZone
    && !price.loading;

  return (
    <div className="min-h-[100dvh] bg-background safe-top pb-nav">
      {paymentCheckout && (
        <PaymobCheckoutModal
          checkoutUrl={paymentCheckout.checkoutUrl}
          intentId={paymentCheckout.intentId}
          onSuccess={() => { setPaymentCheckout(null); clearDraft(); navigate(`/store/track/${paymentCheckout.deliveryId}`); }}
          onError={(msg) => { setPaymentCheckout(null); toast.error(msg); }}
          onClose={() => setPaymentCheckout(null)}
        />
      )}

      <div className="px-5 pt-6 pb-3 flex items-center gap-3">
        <button onClick={() => navigate(-1)} className="icon-btn -ml-2">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <h1 className="text-lg font-bold">{t.store.createDelivery}</h1>
      </div>

      {pickupCoords && dropoffCoords && (
        <GoogleMapView
          className="mx-5 h-60 mb-4"
          pickupLocation={pickupCoords}
          dropoffLocation={dropoffCoords}
          pickupLabel="P"
          dropoffLabel="D"
          showCurrentLocationBtn
          routePath={price.routePath}
        />
      )}

      <form onSubmit={handleSubmit} className="px-5 pb-8 space-y-4">
        {/* Pickup */}
        <button
          type="button"
          onClick={() => setPickerOpen('pickup')}
          className="flex items-center gap-3 w-full h-12 px-3 rounded-md border border-input bg-background text-left"
        >
          <MapPin className="w-4 h-4 text-accent shrink-0" />
          <span className={cn('text-base truncate', !pickup.address && 'text-muted-foreground')}>
            {pickup.address || t.store.pickupAddress}
          </span>
        </button>

        {/* Dropoff — map pin (mandatory) */}
        <button
          type="button"
          onClick={() => setPickerOpen('dropoff')}
          className={cn(
            'flex items-center gap-3 w-full h-12 px-3 rounded-md border text-left transition-colors',
            dropoff.address
              ? 'border-primary bg-primary/5 text-foreground'
              : 'border-destructive/50 bg-background text-muted-foreground'
          )}
        >
          <MapPin className={cn('w-4 h-4 shrink-0', dropoff.address ? 'text-primary' : 'text-destructive')} />
          <span className="text-base truncate">
            {dropoff.address || `${t.store.dropoffAddress} *`}
          </span>
        </button>

        {/* Dropoff written address — mandatory */}
        <div className="space-y-1">
          <Input
            placeholder={`${t.store.dropoffAddress || 'Dropoff address'} (written) *`}
            value={dropoffText}
            onChange={(e) => setDropoffText(e.target.value)}
            className={cn('h-12 text-base', !dropoffText.trim() && 'border-destructive/50')}
          />
          {!dropoffText.trim() && (
            <p className="text-xs text-destructive px-1">Required</p>
          )}
        </div>

        {/* Cash Payment */}
        <div className="space-y-3">
          <label className="text-sm font-medium">{t.store.isCashPayment}</label>
          <div className="grid grid-cols-2 gap-3">
            {[
              { value: true, label: t.store.yes },
              { value: false, label: t.store.no },
            ].map(({ value, label }) => (
              <button
                key={String(value)}
                type="button"
                onClick={() => { setIsCash(value); if (!value) setCashAmount(''); }}
                className={cn(
                  'py-3 rounded-xl border-2 transition-all text-sm font-semibold',
                  isCash === value
                    ? 'border-foreground bg-foreground text-background'
                    : 'border-border hover:border-muted-foreground'
                )}
              >
                {label}
              </button>
            ))}
          </div>
          {isCash && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              className="relative"
            >
              <Banknote className="absolute left-3 top-3.5 w-4 h-4 text-accent" />
              <Input
                placeholder={t.store.cashAmountPlaceholder}
                value={cashAmount}
                onChange={(e) => setCashAmount(e.target.value)}
                type="number"
                min="0"
                className="h-12 pl-10 text-base"
              />
            </motion.div>
          )}
        </div>

        {/* Customer Phone — mandatory */}
        <div className="space-y-2">
          <label className="text-sm font-medium">
            {t.store.customerPhone} <span className="text-destructive">*</span>
          </label>
          <div className="relative">
            <Phone className="absolute left-3 top-3.5 w-4 h-4 text-primary" />
            <Input
              placeholder={t.store.customerPhonePlaceholder}
              value={customerPhone}
              onChange={(e) => setCustomerPhone(e.target.value)}
              type="tel"
              className={cn(
                'h-12 pl-10 text-base',
                !customerPhone.trim() && 'border-destructive/50'
              )}
            />
          </div>
          {!customerPhone.trim() && (
            <p className="text-xs text-destructive px-1">Required</p>
          )}
        </div>

        <motion.div whileTap={{ scale: 0.98 }}>
          <Button
            type="submit"
            disabled={!canSubmit}
            className="w-full h-14 text-base font-bold rounded-2xl"
          >
            {loading ? <Loader2 className="w-5 h-5 animate-spin" /> : t.store.requestDriver}
          </Button>
        </motion.div>
      </form>

      <AddressPickerSheet
        open={pickerOpen === 'pickup'}
        onClose={() => setPickerOpen(null)}
        onSelect={(address, lat, lng) => { setPickup({ address, lat, lng }); setPickerOpen(null); }}
        title={t.addressPicker?.pickupTitle || 'Pickup Location'}
        type="pickup"
      />

      <AddressPickerSheet
        open={pickerOpen === 'dropoff'}
        onClose={() => setPickerOpen(null)}
        onSelect={(address, lat, lng) => { setDropoff({ address, lat, lng }); setPickerOpen(null); }}
        title={t.addressPicker?.dropoffTitle || 'Dropoff Location'}
        type="dropoff"
      />

      <DeliveryPriceBar
        loading={price.loading}
        finalPrice={price.finalPrice}
        distanceKm={price.distanceKm}
        hasLocations={!!(pickupCoords && dropoffCoords)}
        error={price.error}
        outOfZone={price.outOfZone}
      />
    </div>
  );
}
