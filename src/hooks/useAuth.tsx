import { useState, useEffect } from 'react';
import { supabase } from '@/integrations/supabase/client';
import type { User } from '@supabase/supabase-js';

export type AppRole = 'store' | 'driver' | 'admin';

const withTimeout = async <T,>(promise: PromiseLike<T>, ms: number, message: string): Promise<T> => {
  let timeoutId: number | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = window.setTimeout(() => reject(new Error(message)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timeoutId) window.clearTimeout(timeoutId);
  }
};

const getErrorMessage = (error: unknown) => {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && 'message' in error) {
    return String((error as { message?: unknown }).message || '');
  }
  return '';
};

const getFunctionErrorMessage = async (error: unknown, fallback: string) => {
  try {
    const body = await (error as { context?: { json?: () => Promise<{ error?: unknown }> } })?.context?.json?.();
    if (body?.error) return String(body.error);
  } catch {
    // fall through
  }
  return getErrorMessage(error) || fallback;
};

const normalizeEmail = (email: string) => email.trim().toLowerCase();

export function useAuth() {
  const [user, setUser] = useState<User | null>(null);
  const [role, setRole] = useState<AppRole | null>(null);
  const [loading, setLoading] = useState(true);
  const [mustChangePassword, setMustChangePassword] = useState(false);
  const [mustChangePasswordLoading, setMustChangePasswordLoading] = useState(true);

  // ── Role resolution ──────────────────────────────────────────────────────
  useEffect(() => {
    let mounted = true;
    let authVersion = 0;

    const fetchRole = async (authUser: User): Promise<AppRole | null> => {
      try {
        const userId = authUser.id;
        const roleChecks = await Promise.all(
          (['admin', 'driver', 'store'] as const).map(async (candidate) => {
            const { data } = await withTimeout(
              supabase.rpc('has_role', { _user_id: userId, _role: candidate }),
              3000,
              'Role check timed out.'
            ).catch(() => ({ data: false }));
            return data ? candidate : null;
          }),
        );

        const matchedRole = roleChecks.find(Boolean);
        if (matchedRole) return matchedRole;

        const metadataRole = authUser.user_metadata?.selected_role;
        if (metadataRole === 'store' || metadataRole === 'driver') {
          const { data } = await withTimeout(
            supabase.rpc('has_role', { _user_id: userId, _role: metadataRole }),
            3000,
            'Role check timed out.'
          ).catch(() => ({ data: false }));
          if (data) return metadataRole;
        }

        const [storeRes, driverRes] = await Promise.all([
          supabase.from('store_profiles').select('user_id').eq('user_id', userId).maybeSingle(),
          supabase.from('driver_profiles').select('user_id').eq('user_id', userId).maybeSingle(),
        ]);
        if (storeRes.data) return 'store';
        if (driverRes.data) return 'driver';
        return null;
      } catch {
        return null;
      }
    };

    const getCachedRole = (userId: string): AppRole | null => {
      try { return (localStorage.getItem(`tawseel_role_${userId}`) as AppRole) || null; } catch { return null; }
    };

    const setCachedRole = (userId: string, r: AppRole) => {
      try { localStorage.setItem(`tawseel_role_${userId}`, r); } catch {}
    };

    const resolveSession = async (sessionUser: User | null, version: number, skipRoleFetch = false) => {
      if (!mounted || version !== authVersion) return;
      setUser(sessionUser);

      if (!sessionUser) {
        setRole(null);
        setMustChangePassword(false);
        setMustChangePasswordLoading(false);
        setLoading(false);
        return;
      }

      const cached = getCachedRole(sessionUser.id);
      if (cached) {
        setRole(cached);
        setLoading(false);
        if (skipRoleFetch) return;
        fetchRole(sessionUser).then((fresh) => {
          if (!mounted || !fresh) return;
          setRole(fresh);
          setCachedRole(sessionUser.id, fresh);
        }).catch(() => {});
        return;
      }

      setLoading(true);
      const userRole = await withTimeout(
        fetchRole(sessionUser),
        5000,
        'Role check took too long.'
      ).catch(() => null);

      if (!mounted || version !== authVersion) return;
      setRole(userRole);
      if (userRole) setCachedRole(sessionUser.id, userRole);
      setLoading(false);
    };

    const bootstrap = async () => {
      const version = ++authVersion;
      const sessionRes = await withTimeout(
        supabase.auth.getSession(),
        5000,
        'Session restore took too long.'
      ).catch(() => ({ data: { session: null } }));
      const u = sessionRes.data.session?.user ?? null;
      await resolveSession(u, version);
    };

    bootstrap();

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (!mounted) return;
      const version = ++authVersion;
      const u = session?.user ?? null;
      const isTokenRefresh = event === 'TOKEN_REFRESHED';
      window.setTimeout(() => { void resolveSession(u, version, isTokenRefresh); }, 0);
    });

    const safetyTimeout = window.setTimeout(() => { if (mounted) setLoading(false); }, 10000);

    return () => {
      mounted = false;
      window.clearTimeout(safetyTimeout);
      subscription.unsubscribe();
    };
  }, []);

  // ── must_change_password: fetch + realtime subscription ─────────────────
  useEffect(() => {
    if (!user) {
      setMustChangePassword(false);
      setMustChangePasswordLoading(false);
      return;
    }
    if (role === 'admin') {
      setMustChangePassword(false);
      setMustChangePasswordLoading(false);
      return;
    }

    let mounted = true;
    setMustChangePasswordLoading(true);

    // Fetch current state
    supabase
      .from('account_security')
      .select('must_change_password')
      .eq('user_id', user.id)
      .maybeSingle()
      .then(({ data }) => {
        if (!mounted) return;
        setMustChangePassword(data?.must_change_password ?? false);
        setMustChangePasswordLoading(false);
      })
      .catch(() => {
        if (mounted) setMustChangePasswordLoading(false);
      });

    // Realtime: admin may reset while the app is open
    const channel = supabase
      .channel(`acct-security-${user.id}`)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'account_security', filter: `user_id=eq.${user.id}` },
        (payload) => {
          const updated = payload.new as { must_change_password?: boolean };
          if (mounted) setMustChangePassword(updated.must_change_password ?? false);
        }
      )
      .subscribe();

    return () => {
      mounted = false;
      supabase.removeChannel(channel);
    };
  }, [user?.id]);

  // ── Auth actions ─────────────────────────────────────────────────────────
  const signUp = async (email: string, password: string, fullName: string, phone: string, selectedRole: AppRole) => {
    const cleanEmail = normalizeEmail(email);
    const { data, error } = await withTimeout(
      supabase.functions.invoke('signup-user', {
        body: { email: cleanEmail, password, fullName, phone, role: selectedRole },
      }),
      12000,
      'Signup took too long. Please try again.'
    );

    if (error) throw new Error(await getFunctionErrorMessage(error, 'Signup failed'));
    if (data?.error) throw new Error(data.error);

    // Auto-login after account creation
    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { data: signInData, error: signInError } = await withTimeout(
          supabase.auth.signInWithPassword({ email: cleanEmail, password }),
          10000,
          'Login took too long. Please try again.'
        );
        if (!signInError) return signInData;
        lastError = signInError;
      } catch (e) {
        lastError = e;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    console.warn('[useAuth] auto-login after signup failed', lastError);
    return { user: { id: data.user_id } } as Awaited<ReturnType<typeof signIn>>;
  };

  const signIn = async (email: string, password: string) => {
    const { data, error } = await withTimeout(
      supabase.auth.signInWithPassword({ email: normalizeEmail(email), password }),
      8000,
      'Login took too long. Please try again.'
    );
    if (error) throw error;
    return data;
  };

  const signOut = async () => {
    setUser(null);
    setRole(null);
    setMustChangePassword(false);
    try {
      await Promise.race([
        supabase.auth.signOut(),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    } catch (e) {
      console.warn('[useAuth] signOut error', e);
    }
    try {
      Object.keys(localStorage)
        .filter((k) => k.startsWith('sb-') || k.includes('supabase') || k.startsWith('otp_verified_') || k.startsWith('tawseel_role_'))
        .forEach((k) => localStorage.removeItem(k));
    } catch {}
    window.location.replace('/auth');
  };

  return { user, role, loading, mustChangePassword, mustChangePasswordLoading, signUp, signIn, signOut };
}
