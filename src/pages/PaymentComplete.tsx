import { useEffect, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { supabase } from '@/integrations/supabase/client';
import { Loader2, CheckCircle, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';

type Status = 'pending' | 'paid' | 'card_saved' | 'failed';

export default function PaymentComplete() {
  const { intentId } = useParams<{ intentId: string }>();
  const navigate = useNavigate();
  const [status, setStatus] = useState<Status>('pending');
  const [returnTo, setReturnTo] = useState<string | null>(null);

  // Poll the payment_intents row until terminal status or 30 s timeout
  useEffect(() => {
    if (!intentId) { setStatus('failed'); return; }
    let cancelled = false;
    let attempts = 0;
    let timer: number;

    const check = async () => {
      const { data } = await supabase
        .from('payment_intents')
        .select('status, return_to')
        .eq('id', intentId)
        .maybeSingle();

      if (cancelled) return;

      const s = data?.status as Status | undefined;
      if (s === 'paid' || s === 'card_saved') {
        setStatus(s);
        setReturnTo(data?.return_to ?? null);
      } else if (s === 'failed' || attempts >= 15) {
        setStatus('failed');
      } else {
        attempts++;
        timer = window.setTimeout(check, 2000);
      }
    };

    timer = window.setTimeout(check, 800);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [intentId]);

  // Navigate once we have a terminal success status
  useEffect(() => {
    if (status !== 'paid' && status !== 'card_saved') return;
    const dest = returnTo || '/';
    const t = window.setTimeout(() => navigate(dest, { replace: true }), 1600);
    return () => window.clearTimeout(t);
  }, [status, returnTo, navigate]);

  if (status === 'pending') {
    return (
      <div className="min-h-[100dvh] flex flex-col items-center justify-center bg-background gap-4">
        <Loader2 className="w-10 h-10 animate-spin text-primary" />
        <p className="text-sm text-muted-foreground">Processing payment…</p>
      </div>
    );
  }

  if (status === 'paid' || status === 'card_saved') {
    return (
      <div className="min-h-[100dvh] flex flex-col items-center justify-center bg-background gap-4">
        <CheckCircle className="w-16 h-16 text-primary" />
        <h2 className="text-xl font-bold">
          {status === 'card_saved' ? 'Card saved!' : 'Payment complete!'}
        </h2>
        <p className="text-sm text-muted-foreground">Redirecting…</p>
      </div>
    );
  }

  return (
    <div className="min-h-[100dvh] flex flex-col items-center justify-center bg-background gap-4 px-6 text-center">
      <XCircle className="w-16 h-16 text-destructive" />
      <h2 className="text-xl font-bold">Payment failed</h2>
      <p className="text-sm text-muted-foreground">
        Your card could not be saved. Please try again.
      </p>
      <Button onClick={() => navigate(-1)} className="mt-2 h-12 px-8 rounded-xl font-bold">
        Go back
      </Button>
    </div>
  );
}
