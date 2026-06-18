import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, Wallet } from 'lucide-react';
import { useAuth } from '@/hooks/useAuth';
import { supabase } from '@/integrations/supabase/client';

export default function StoreCredit() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const [credit, setCredit] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!user) return;
    supabase
      .from('store_profiles')
      .select('store_credit')
      .eq('user_id', user.id)
      .maybeSingle()
      .then(({ data }) => {
        setCredit(typeof data?.store_credit === 'number' ? data.store_credit : 0);
        setLoading(false);
      });
  }, [user]);

  return (
    <div className="min-h-[100dvh] bg-background safe-top">
      <div className="px-5 pt-6 pb-3 flex items-center gap-3">
        <button onClick={() => navigate(-1)} className="icon-btn -ml-2">
          <ArrowLeft className="w-5 h-5" />
        </button>
        <h1 className="text-lg font-bold">Store Credit</h1>
      </div>

      <div className="px-5 pt-8 flex flex-col items-center gap-6">
        <div className="w-20 h-20 rounded-3xl bg-primary/10 flex items-center justify-center">
          <Wallet className="w-10 h-10 text-primary" />
        </div>

        <div className="text-center space-y-1">
          <p className="text-sm text-muted-foreground">Available Balance</p>
          {loading ? (
            <div className="h-10 w-32 rounded-lg bg-muted animate-pulse mx-auto" />
          ) : (
            <p className="text-4xl font-bold">
              {credit?.toFixed(2)} <span className="text-xl font-medium text-muted-foreground">EGP</span>
            </p>
          )}
        </div>

        <div className="w-full bg-card border border-border rounded-2xl p-5 space-y-2">
          <p className="text-sm font-semibold">About Store Credit</p>
          <p className="text-sm text-muted-foreground leading-relaxed">
            Store credit is added when you cancel a paid order and choose credit instead of a refund. It is automatically applied to your next delivery payment.
          </p>
        </div>
      </div>
    </div>
  );
}
