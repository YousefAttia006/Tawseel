import { useState, useEffect, useCallback } from 'react';
import { Capacitor } from '@capacitor/core';
import { supabase } from '@/integrations/supabase/client';
import { useAuth } from './useAuth';
import { toast } from 'sonner';

export interface PaymentCard {
  id: string;
  masked_pan: string | null;
  card_type: string | null;
  is_default: boolean;
  created_at: string;
}

export function usePaymentCard() {
  const { user } = useAuth();
  const [card, setCard] = useState<PaymentCard | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchCard = useCallback(async () => {
    if (!user) { setCard(null); setLoading(false); return; }
    setLoading(true);
    const { data } = await supabase
      .from('payment_cards')
      .select('id, masked_pan, card_type, is_default, created_at')
      .eq('user_id', user.id)
      .eq('is_default', true)
      .maybeSingle();
    setCard(data as PaymentCard | null);
    setLoading(false);
  }, [user?.id]);

  useEffect(() => { fetchCard(); }, [fetchCard]);

  const startCardSave = async (returnTo: string): Promise<{ intentId: string; checkoutUrl: string; clientSecret: string; publicKey: string }> => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session) { toast.error('Session expired. Please log in again.'); throw new Error('Not authenticated'); }

    const { data, error } = await supabase.functions.invoke('create-paymob-intent', {
      body: { intent_type: 'card_save', return_to: returnTo, native: Capacitor.isNativePlatform() },
    });

    if (error || !data?.checkout_url) {
      const msg = data?.error || (error instanceof Error ? error.message : 'Failed to start checkout');
      throw new Error(msg);
    }

    return {
      intentId: data.intent_id as string,
      checkoutUrl: data.checkout_url as string,
      clientSecret: data.client_secret as string,
      publicKey: data.public_key as string,
    };
  };

  return { card, loading, hasCard: !!card, refetch: fetchCard, startCardSave };
}
