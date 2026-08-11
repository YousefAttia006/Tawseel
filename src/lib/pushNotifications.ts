/**
 * Push Notifications — Firebase FCM (Android) + APNs (iOS)
 * Uses @capacitor/push-notifications — no third-party SDK needed.
 *
 * Flow:
 * 1. App opens → install listeners → request permission → register()
 * 2. The `registration` event delivers the FCM/APNs token. We cache it (in
 *    memory AND localStorage) so it is never lost even if the event fires
 *    before the user is signed in, or across app reloads.
 * 3. When the user is authenticated (sign-in or restored session), the cached
 *    token is persisted to Supabase `device_tokens` for that user.
 * 4. Admin sends notification → send-push edge function reads tokens → APNs/FCM.
 *
 * IMPORTANT ordering rule: all listeners MUST be added BEFORE calling
 * register(), otherwise the `registration` event can fire before the listener
 * exists and the token is silently lost (this was a real production bug).
 */
import { supabase } from '@/integrations/supabase/client';

const TOKEN_STORAGE_KEY = 'tawseel_push_token';

let initialized = false;
let cachedToken: string | null = readStoredToken();
let authListenerAttached = false;

function readStoredToken(): string | null {
  try { return localStorage.getItem(TOKEN_STORAGE_KEY); } catch { return null; }
}

function storeToken(token: string) {
  cachedToken = token;
  try { localStorage.setItem(TOKEN_STORAGE_KEY, token); } catch { /* ignore */ }
}

export async function initPushNotifications() {
  if (initialized) return;

  try {
    const { Capacitor } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) return;

    const { PushNotifications } = await import('@capacitor/push-notifications');

    // ── Install ALL listeners BEFORE register() ──────────────────────────────
    // register() can trigger the `registration` event synchronously-fast, so the
    // listeners must already be attached or the token event is missed entirely.

    // Token received — cache it durably, then persist for the current user.
    PushNotifications.addListener('registration', async (token) => {
      // Do not log the full token (it is a device credential).
      console.log('[Push] Registration token received');
      storeToken(token.value);
      await saveTokenToSupabase(token.value);
    });

    PushNotifications.addListener('registrationError', (err) => {
      console.error('[Push] Registration error:', err.error);
    });

    // Foreground notification received — neither iOS nor Android auto-shows a
    // banner while the app is open, so re-display it as a local notification.
    PushNotifications.addListener('pushNotificationReceived', async (notification) => {
      console.log('[Push] Notification received in foreground');
      try {
        const { LocalNotifications } = await import('@capacitor/local-notifications');
        await LocalNotifications.schedule({
          notifications: [{
            id: Date.now() % 2147483647,
            title: notification.title ?? '',
            body: notification.body ?? '',
            schedule: { at: new Date(Date.now() + 100) },
          }],
        });
      } catch (e) {
        console.error('[Push] Failed to show foreground banner:', e);
      }
    });

    // Notification tapped
    PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
      console.log('[Push] Notification tapped:', action.notification?.id);
    });

    // Persist the cached token whenever we become (or already are) authenticated.
    // Attached once; guarded so multiple init calls don't stack listeners.
    if (!authListenerAttached) {
      authListenerAttached = true;
      supabase.auth.onAuthStateChange((event) => {
        if (event === 'SIGNED_IN' || event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED') {
          if (cachedToken) {
            // Token already received — (re)link it to the now-authenticated user.
            saveTokenToSupabase(cachedToken);
          }
        }
      });
    }

    // ── Permissions ──────────────────────────────────────────────────────────
    const permResult = await PushNotifications.requestPermissions();
    if (permResult.receive !== 'granted') {
      console.log('[Push] Permission not granted:', permResult.receive);
      // Mark initialized so we don't re-stack listeners; without permission there
      // is nothing more to do until the user enables notifications in Settings.
      initialized = true;
      return;
    }

    // Local notifications permission — needed to show a banner ourselves when a
    // push arrives while the app is in the foreground. Best-effort.
    try {
      const { LocalNotifications } = await import('@capacitor/local-notifications');
      await LocalNotifications.requestPermissions();
    } catch (e) {
      console.error('[Push] LocalNotifications permission error:', e);
    }

    // ── Register (listeners are already attached above) ──────────────────────
    initialized = true;
    await PushNotifications.register();
  } catch (e) {
    console.error('[Push] Init error:', e);
  }
}

async function saveTokenToSupabase(token: string) {
  try {
    const { data: { user } } = await supabase.auth.getUser();
    const { Capacitor } = await import('@capacitor/core');
    const platform = Capacitor.getPlatform(); // 'ios' or 'android'

    if (!user) {
      // Not signed in yet — record the token with no account linkage so an
      // "everyone with the app installed" broadcast can still reach this device.
      // Best-effort: if this table/policy is unavailable it must NOT break the
      // signed-in flow, and the token stays cached locally to be linked on login.
      const { error } = await supabase
        .from('anonymous_device_tokens')
        .upsert({ token, platform }, { onConflict: 'token' });
      if (error) console.error('[Push] Failed to save anonymous token:', error.message);
      return;
    }

    const { error } = await supabase
      .from('device_tokens')
      .upsert(
        {
          user_id: user.id,
          token,
          platform,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'user_id,token' }
      );

    if (error) {
      console.error('[Push] Failed to save token:', error.message);
    } else {
      console.log('[Push] Token saved for current user');
    }
  } catch (e) {
    console.error('[Push] saveToken error:', e);
  }
}

/**
 * Call this after login so the token is always linked to the current user.
 * Uses the cached token directly (no re-register needed) so it works even if
 * the OS won't fire a fresh `registration` event on a device it already knows.
 */
export async function linkPushTokenToCurrentUser() {
  if (!initialized) {
    await initPushNotifications();
    return;
  }
  if (cachedToken) {
    await saveTokenToSupabase(cachedToken);
    return;
  }
  // No token cached yet — ask the OS to (re)deliver one via the existing listener.
  try {
    const { Capacitor } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) return;
    const { PushNotifications } = await import('@capacitor/push-notifications');
    await PushNotifications.register();
  } catch { /* noop */ }
}

/** Remove this device's token for the current user on logout. */
export async function unlinkPushToken() {
  try {
    const { Capacitor } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) return;
    if (!cachedToken) return;

    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;
    await supabase
      .from('device_tokens')
      .delete()
      .eq('user_id', user.id)
      .eq('token', cachedToken);
  } catch { /* noop */ }
}
