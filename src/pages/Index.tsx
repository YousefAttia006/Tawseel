import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '@/hooks/useAuth';
import { supabase } from '@/integrations/supabase/client';

const Index = () => {
  const { user, role, loading, authStatus } = useAuth();
  const navigate = useNavigate();

  useEffect(() => {
    // Only send to /auth when Supabase confirms there is no session. A transient
    // restore/role failure keeps `loading` true (spinner) — never a redirect.
    if (authStatus === 'unauthenticated') {
      navigate('/auth', { replace: true });
      return;
    }

    if (loading || !user) return;

    // Authenticated — route by role
    const routeDriver = async () => {
      // On a freshly-created session the driver_profiles read can race ahead
      // of RLS/session propagation and come back empty even though the
      // profile exists. Retry briefly before treating "no row" as ground
      // truth — this is what caused active drivers to be bounced to
      // onboarding on their very first login after signing in.
      let profile: { onboarding_completed: boolean; approval_status: string } | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        const { data, error } = await supabase.from('driver_profiles')
          .select('onboarding_completed, approval_status')
          .eq('user_id', user.id).maybeSingle();
        if (data) { profile = data; break; }
        if (error) break;
        if (attempt < 2) await new Promise((r) => setTimeout(r, 400));
      }

      if (!profile || !profile.onboarding_completed) {
        navigate('/driver/status', { replace: true });
        return;
      }
      if (profile.approval_status === 'pending' || profile.approval_status === 'rejected') {
        navigate('/driver/status', { replace: true });
        return;
      }
      if (profile.approval_status === 'approved') {
        const { data: payout } = await supabase.from('driver_payout_methods')
          .select('id').eq('driver_user_id', user.id).maybeSingle();
        if (!payout) {
          navigate('/driver/congrats', { replace: true });
          return;
        }
      }
      navigate('/driver', { replace: true });
    };

    console.log('[Index] Routing for role:', role);
    switch (role) {
      case 'store': navigate('/store', { replace: true }); break;
      case 'driver': routeDriver(); break;
      case 'admin': navigate('/admin', { replace: true }); break;
      default: navigate('/auth', { replace: true });
    }
  }, [user, role, loading, navigate]);

  return (
    <div className="min-h-[100dvh] flex items-center justify-center bg-background">
      <div className="animate-pulse w-4 h-4 rounded-full bg-accent" />
    </div>
  );
};

export default Index;
