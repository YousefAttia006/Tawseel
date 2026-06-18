import { useEffect, useRef } from 'react';
import { Loader2, Lock, X } from 'lucide-react';
import { supabase } from '@/integrations/supabase/client';

interface Props {
  checkoutUrl: string;
  intentId: string;
  onSuccess: () => void;
  onError: (msg: string) => void;
  onClose: () => void;
}

export function PaymobCheckoutModal({ checkoutUrl, intentId, onSuccess, onError, onClose }: Props) {
  const resolvedRef = useRef(false);

  useEffect(() => {
    let browser: typeof import('@capacitor/browser').Browser | null = null;

    const resolve = async (status: 'paid' | 'card_saved' | 'failed') => {
      if (resolvedRef.current) return;
      resolvedRef.current = true;
      try { await browser?.close(); } catch {}
      if (status === 'failed') {
        onError('Payment failed. Please check your card details and try again.');
      } else {
        onSuccess();
      }
    };

    const openBrowser = async () => {
      try {
        const { Capacitor } = await import('@capacitor/core');
        if (Capacitor.isNativePlatform()) {
          const { Browser } = await import('@capacitor/browser');
          browser = Browser;

          // If Realtime is slow, close as soon as user finishes browsing + poll DB
          await Browser.addListener('browserFinished', async () => {
            if (resolvedRef.current) return;
            // Poll DB for up to 15s before giving up
            for (let i = 0; i < 15; i++) {
              await new Promise(r => setTimeout(r, 1000));
              const { data } = await supabase
                .from('payment_intents')
                .select('status')
                .eq('id', intentId)
                .single();
              const s = data?.status as string | undefined;
              if (s === 'paid' || s === 'card_saved') { resolve('paid'); return; }
              if (s === 'failed') { resolve('failed'); return; }
            }
            // Browser closed without confirmed payment — let user retry
            if (!resolvedRef.current) onClose();
          });

          await Browser.open({ url: checkoutUrl, presentationStyle: 'fullscreen' });
        } else {
          window.open(checkoutUrl, '_blank');
        }
      } catch (e) {
        console.error('Failed to open browser:', e);
        window.open(checkoutUrl, '_blank');
      }
    };

    openBrowser();

    // Realtime — fires as soon as webhook updates the row (usually before browser closes)
    const channel = supabase
      .channel(`payment-intent-${intentId}`)
      .on(
        'postgres_changes',
        {
          event: 'UPDATE',
          schema: 'public',
          table: 'payment_intents',
          filter: `id=eq.${intentId}`,
        },
        (payload) => {
          const status = (payload.new as { status: string }).status;
          if (status === 'card_saved' || status === 'paid') resolve('paid');
          else if (status === 'failed') resolve('failed');
        },
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
      try { browser?.removeAllListeners(); } catch {}
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intentId]);

  return (
    <div className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 bg-background/90 backdrop-blur-sm safe-top">
      <div className="flex flex-col items-center gap-3 px-8 text-center">
        <div className="w-14 h-14 rounded-2xl bg-primary/10 flex items-center justify-center">
          <Lock className="w-7 h-7 text-primary" />
        </div>
        <Loader2 className="w-6 h-6 animate-spin text-primary" />
        <p className="text-sm font-semibold">Secure Payment</p>
        <p className="text-xs text-muted-foreground">Complete the payment in the browser that just opened. This screen will close automatically when done.</p>
      </div>
      <button
        onClick={async () => {
          try { await import('@capacitor/browser').then(m => m.Browser.close()); } catch {}
          onClose();
        }}
        className="mt-2 flex items-center gap-1.5 text-xs text-muted-foreground"
      >
        <X className="w-3.5 h-3.5" /> Cancel
      </button>
    </div>
  );
}
