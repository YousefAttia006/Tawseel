import { useSwipeBack } from '@/hooks/useSwipeBack';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, ArrowRight, CreditCard, Loader2, CheckCircle, RefreshCw } from 'lucide-react';
import { useLanguage } from '@/i18n/LanguageContext';
import { usePaymentCard } from '@/hooks/usePaymentCard';
import { PaymobCheckoutModal } from '@/components/PaymobCheckoutModal';
import { Button } from '@/components/ui/button';
import { toast } from 'sonner';
import { Capacitor } from '@capacitor/core';
import PaymobNative from '@/lib/paymob-native';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from '@/hooks/useAuth';

export default function StoreSettingsPayment() {
  const { t, dir } = useLanguage();
  const navigate = useNavigate();
  useSwipeBack();
  const BackIcon = dir === 'rtl' ? ArrowRight : ArrowLeft;
  const { user } = useAuth();
  const { card, loading, hasCard, refetch, startCardSave } = usePaymentCard();
  const [saving, setSaving] = useState(false);
  const [checkout, setCheckout] = useState<{ intentId: string; checkoutUrl: string } | null>(null);

  const handleAddCard = async () => {
    setSaving(true);
    try {
      const result = await startCardSave('/store/settings/payment');

      if (Capacitor.getPlatform() === 'ios') {
        // iOS native — Paymob SDK sheet (no browser opens)
        const pay = await PaymobNative.pay({
          publicKey: result.publicKey,
          clientSecret: result.clientSecret,
          showSaveCard: true,
          saveCardDefault: true,
        });
        if (pay.status === 'successful') {
          // Poll for TOKEN webhook to save card in DB (up to 10s)
          for (let i = 0; i < 10; i++) {
            await new Promise(r => setTimeout(r, 1000));
            const { data: c } = await supabase.from('payment_cards').select('id').eq('user_id', user!.id).eq('is_default', true).maybeSingle();
            if (c) break;
          }
          await refetch();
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
      setSaving(false);
    }
  };

  return (
    <div className="min-h-[100dvh] bg-background safe-top">
      {checkout && (
        <PaymobCheckoutModal
          checkoutUrl={checkout.checkoutUrl}
          intentId={checkout.intentId}
          onSuccess={() => { setCheckout(null); refetch(); toast.success('Card saved successfully!'); }}
          onError={(msg) => { setCheckout(null); toast.error(msg); }}
          onClose={() => setCheckout(null)}
        />
      )}
      <div className="px-5 pt-6 pb-4 flex items-center gap-3">
        <button onClick={() => navigate(-1)} className="icon-btn -ms-2">
          <BackIcon className="w-5 h-5" />
        </button>
        <h1 className="text-lg font-bold">{t.settings.paymentInfo}</h1>
      </div>

      <div className="px-5 space-y-4">
        {loading ? (
          <div className="flex justify-center py-12">
            <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
          </div>
        ) : hasCard && card ? (
          <div className="bg-card border border-border/60 rounded-2xl p-5 shadow-sm space-y-4">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-primary/10 flex items-center justify-center">
                <CreditCard className="w-5 h-5 text-primary" />
              </div>
              <div className="flex-1">
                <p className="font-semibold text-sm">
                  {card.card_type ? `${card.card_type} ` : ''}
                  {card.masked_pan ?? 'Saved card'}
                </p>
                <p className="text-xs text-muted-foreground flex items-center gap-1 mt-0.5">
                  <CheckCircle className="w-3 h-3 text-primary" />
                  Active payment method
                </p>
              </div>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={handleAddCard}
              disabled={saving}
              className="w-full h-10 rounded-xl text-sm"
            >
              {saving ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <>
                  <RefreshCw className="w-4 h-4 me-2" />
                  Replace card
                </>
              )}
            </Button>
          </div>
        ) : (
          <div className="bg-card border border-border/60 rounded-2xl p-6 shadow-sm text-center space-y-4">
            <CreditCard className="w-10 h-10 mx-auto text-muted-foreground/40" />
            <div className="space-y-1">
              <p className="font-semibold text-sm">No card on file</p>
              <p className="text-xs text-muted-foreground">
                Add a card to enable deliveries. A 1 EGP verification charge will be made and is non-refundable.
              </p>
            </div>
            <Button
              onClick={handleAddCard}
              disabled={saving}
              className="w-full h-12 rounded-xl font-bold"
            >
              {saving ? <Loader2 className="w-5 h-5 animate-spin" /> : 'Add payment card'}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
