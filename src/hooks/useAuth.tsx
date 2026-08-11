import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { unlinkPushToken } from '@/lib/pushNotifications';
import type { User } from '@supabase/supabase-js';

export type AppRole = 'store' | 'driver' | 'admin';

// Session confirmation state — kept explicitly separate from "no user" so that
// a TEMPORARY restore timeout is never mistaken for a confirmed logout.
export type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated';
// Role resolution state — an ERROR (network/RLS/timeout) is distinct from a
// confirmed "this account genuinely has no role".
export type RoleStatus = 'pending' | 'resolved' | 'error';

interface AuthContextValue {
  user: User | null;
  role: AppRole | null;
  loading: boolean;
  authStatus: AuthStatus;
  roleStatus: RoleStatus;
  mustChangePassword: boolean;
  mustChangePasswordLoading: boolean;
  signUp: (email: string, password: string, fullName: string, phone: string, selectedRole: AppRole) => Promise<unknown>;
  signIn: (email: string, password: string) => Promise<unknown>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | undefined>(undefined);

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

// Is there a Supabase auth token persisted in storage? If so, the user HAS a
// session and any restore failure is transient — we must NOT log them out.
const hasPersistedSession = (): boolean => {
  try {
    return Object.keys(localStorage).some(
      (k) => k.startsWith('sb-') && k.endsWith('-auth-token') && !!localStorage.getItem(k),
    );
  } catch {
    return false;
  }
};

// Thrown by fetchRole when the lookup could not be completed (transient), so the
// caller can mark roleStatus='error' and retry instead of assuming "no role".
class RoleLookupError extends Error {}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [role, setRole] = useState<AppRole | null>(null);
  const [authStatus, setAuthStatus] = useState<AuthStatus>('loading');
  const [roleStatus, setRoleStatus] = useState<RoleStatus>('pending');
  const [mustChangePassword, setMustChangePassword] = useState(false);
  const [mustChangePasswordLoading, setMustChangePasswordLoading] = useState(true);

  const mountedRef = useRef(true);
  const authVersionRef = useRef(0);

  // ── Session + role resolution ────────────────────────────────────────────
  useEffect(() => {
    mountedRef.current = true;

    const getCachedRole = (userId: string): AppRole | null => {
      try { return (localStorage.getItem(`tawseel_role_${userId}`) as AppRole) || null; } catch { return null; }
    };
    const setCachedRole = (userId: string, r: AppRole) => {
      try { localStorage.setItem(`tawseel_role_${userId}`, r); } catch { /* ignore */ }
    };

    // Returns the role, or null when the account genuinely has none.
    // Throws RoleLookupError when the lookup could not be completed (transient).
    const fetchRole = async (authUser: User): Promise<AppRole | null> => {
      const userId = authUser.id;
      const roleChecks = await Promise.all(
        (['admin', 'driver', 'store'] as const).map(async (candidate) => {
          const { data } = await withTimeout(
            supabase.rpc('has_role', { _user_id: userId, _role: candidate }),
            3000,
            'Role check timed out.',
          ).catch(() => ({ data: false }));
          return data ? candidate : null;
        }),
      );

      const matchedRole = roleChecks.find(Boolean);
      if (matchedRole) return matchedRole;

      // Trust server-set metadata role as fallback; has_role may not reflect new users yet
      const metadataRole = authUser.user_metadata?.selected_role;
      if (metadataRole === 'store' || metadataRole === 'driver') {
        return metadataRole as AppRole;
      }

      const [storeRes, driverRes] = await Promise.all([
        supabase.from('store_profiles').select('user_id').eq('user_id', userId).maybeSingle(),
        supabase.from('driver_profiles').select('user_id').eq('user_id', userId).maybeSingle(),
      ]);
      // Both profile lookups errored → transient (network/RLS). Do NOT conclude
      // "no role" (which would strand/redirect an authenticated user).
      if (storeRes.error && driverRes.error) {
        throw new RoleLookupError('Role profile lookup failed');
      }
      if (storeRes.data) return 'store';
      if (driverRes.data) return 'driver';
      return null;
    };

    const scheduleRoleRetry = (authUser: User, version: number, attempt: number) => {
      if (attempt > 4) return; // give up retrying; stays authenticated, role error (spinner), recovers on next app open
      window.setTimeout(() => {
        if (!mountedRef.current || version !== authVersionRef.current) return;
        void resolveRole(authUser, version, attempt + 1);
      }, 1500 * Math.min(attempt + 1, 4));
    };

    const resolveRole = async (authUser: User, version: number, attempt = 0) => {
      try {
        const fresh = await withTimeout(fetchRole(authUser), 5000, 'Role check took too long.');
        if (!mountedRef.current || version !== authVersionRef.current) return;
        setRole(fresh);
        setRoleStatus('resolved');
        if (fresh) setCachedRole(authUser.id, fresh);
      } catch {
        if (!mountedRef.current || version !== authVersionRef.current) return;
        // Transient role failure — keep the user authenticated, mark error, retry.
        setRoleStatus('error');
        scheduleRoleRetry(authUser, version, attempt);
      }
    };

    const resolveSession = async (sessionUser: User | null, version: number, skipRoleFetch = false) => {
      if (!mountedRef.current || version !== authVersionRef.current) return;
      setUser(sessionUser);

      if (!sessionUser) {
        // Confirmed no session (this comes from a definitive getSession result
        // or a Supabase auth event, never from a bare timeout).
        setAuthStatus('unauthenticated');
        setRole(null);
        setRoleStatus('resolved');
        setMustChangePassword(false);
        setMustChangePasswordLoading(false);
        return;
      }

      setAuthStatus('authenticated');

      const cached = getCachedRole(sessionUser.id);
      if (cached) {
        setRole(cached);
        setRoleStatus('resolved');
        if (!skipRoleFetch) void resolveRole(sessionUser, version); // refresh in background
        return;
      }

      setRole(null);
      setRoleStatus('pending');
      await resolveRole(sessionUser, version);
    };

    const bootstrap = async () => {
      const version = ++authVersionRef.current;
      try {
        const sessionRes = await withTimeout(
          supabase.auth.getSession(),
          5000,
          'Session restore took too long.',
        );
        const u = sessionRes.data.session?.user ?? null;
        await resolveSession(u, version);
      } catch {
        // getSession timed out. This is NOT a logout. The onAuthStateChange
        // INITIAL_SESSION event below will deliver the real session shortly.
        // Do nothing here so we stay in 'loading' rather than flipping to
        // 'unauthenticated'.
      }
    };

    bootstrap();

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (!mountedRef.current) return;
      const version = ++authVersionRef.current;
      const u = session?.user ?? null;
      const isTokenRefresh = event === 'TOKEN_REFRESHED';
      window.setTimeout(() => { void resolveSession(u, version, isTokenRefresh); }, 0);
    });

    // Fallback: if after a while we still couldn't confirm anything AND there is
    // no persisted session token, it is safe to treat as logged out. If a token
    // IS persisted, we keep waiting (spinner) rather than falsely logging out.
    const fallbackTimeout = window.setTimeout(() => {
      if (!mountedRef.current) return;
      if (authStatus === 'loading' && !hasPersistedSession()) {
        setAuthStatus('unauthenticated');
        setUser(null);
        setRole(null);
        setRoleStatus('resolved');
        setMustChangePasswordLoading(false);
      }
    }, 12000);

    return () => {
      mountedRef.current = false;
      window.clearTimeout(fallbackTimeout);
      subscription.unsubscribe();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

    // Realtime: admin may reset while the app is open. Unique channel name per
    // instance avoids the "add callback after subscribe" collision.
    const channel = supabase
      .channel(`acct-security-${user.id}-${Math.random().toString(36).slice(2)}`)
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'account_security', filter: `user_id=eq.${user.id}` },
        (payload) => {
          const updated = payload.new as { must_change_password?: boolean };
          if (mounted) setMustChangePassword(updated.must_change_password ?? false);
        },
      )
      .subscribe();

    return () => {
      mounted = false;
      supabase.removeChannel(channel);
    };
  }, [user?.id, role]);

  // ── Auth actions ─────────────────────────────────────────────────────────
  const signUp = async (email: string, password: string, fullName: string, phone: string, selectedRole: AppRole) => {
    const cleanEmail = normalizeEmail(email);
    const { data, error } = await withTimeout(
      supabase.functions.invoke('signup-user', {
        body: { email: cleanEmail, password, fullName, phone, role: selectedRole },
      }),
      12000,
      'Signup took too long. Please try again.',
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
          'Login took too long. Please try again.',
        );
        if (!signInError) return signInData;
        lastError = signInError;
      } catch (e) {
        lastError = e;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    console.warn('[useAuth] auto-login after signup failed', lastError);
    return { user: { id: data.user_id } };
  };

  const signIn = async (email: string, password: string) => {
    const { data, error } = await withTimeout(
      supabase.auth.signInWithPassword({ email: normalizeEmail(email), password }),
      8000,
      'Login took too long. Please try again.',
    );
    if (error) throw error;
    return data;
  };

  // Intentional logout — the ONLY place that clears the persisted session.
  const signOut = async () => {
    authVersionRef.current++;
    // Unlink this device's push token from the CURRENT user before signing
    // out. Must happen first — it needs the still-active session to know
    // which user_id row to remove. Without this, a shared/test device that
    // switches accounts leaves the old user's token row behind, so both the
    // old and new user receive pushes on the same physical device.
    try {
      await Promise.race([
        unlinkPushToken(),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]);
    } catch (e) {
      console.warn('[useAuth] unlinkPushToken error', e);
    }
    setUser(null);
    setRole(null);
    setRoleStatus('resolved');
    setAuthStatus('unauthenticated');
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
    } catch { /* ignore */ }
    window.location.replace('/#/auth');
  };

  // Backward-compatible `loading`: true while the session is unknown, or while
  // an authenticated user's role is still pending/errored (never resolved).
  // This keeps route guards showing a spinner — NOT redirecting to /auth —
  // during transient session/role hiccups.
  const loading = authStatus === 'loading' || (authStatus === 'authenticated' && role === null && roleStatus !== 'resolved');

  const value = useMemo<AuthContextValue>(() => ({
    user, role, loading, authStatus, roleStatus,
    mustChangePassword, mustChangePasswordLoading,
    signUp, signIn, signOut,
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [user, role, loading, authStatus, roleStatus, mustChangePassword, mustChangePasswordLoading]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an <AuthProvider>. Wrap the app tree in AuthProvider.');
  }
  return ctx;
}
