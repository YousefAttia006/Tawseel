/**
 * Push Notifications — Firebase FCM (Android) + APNs (iOS)
 * Uses @capacitor/push-notifications — no third-party SDK needed.
 *
 * Flow:
 * 1. App opens → request permission → get FCM/APNs token
 * 2. Save token to Supabase `device_tokens` table with user_id
 * 3. Admin sends notification → edge function reads tokens → calls FCM HTTP v1 API
 */
import { supabase } from '@/integrations/supabase/client';

let initialized = false;
let cachedToken: string | null = null;

export async function initPushNotifications() {
  if (initialized) return;

  try {
    const { Capacitor } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) return;

    const { PushNotifications } = await import('@capacitor/push-notifications');

    // Request permission
    const permResult = await PushNotifications.requestPermissions();
    if (permResult.receive !== 'granted') {
      console.log('[Push] Permission not granted:', permResult.receive);
      return;
    }

    // Register with APNs/FCM — this triggers the `registration` event
    await PushNotifications.register();
    initialized = true;

    // Token received — cache it and save to Supabase
    PushNotifications.addListener('registration', async (token) => {
      console.log('[Push] Token received:', token.value);
      cachedToken = token.value;
      await saveTokenToSupabase(token.value);
    });

    // On auth state change: if we already have a token, save it immediately with the new user
    supabase.auth.onAuthStateChange((event) => {
      if (event === 'SIGNED_IN' || event === 'INITIAL_SESSION' || event === 'TOKEN_REFRESHED') {
        if (cachedToken) {
          // Token already received — just save it now that we have a user
          saveTokenToSupabase(cachedToken);
        } else {
          // Token not received yet — re-register to trigger the event
          PushNotifications.register().catch(() => {});
        }
      }
    });

    PushNotifications.addListener('registrationError', (err) => {
      console.error('[Push] Registration error:', err.error);
    });

    // Foreground notification received
    PushNotifications.addListener('pushNotificationReceived', (notification) => {
      console.log('[Push] Notification received in foreground:', notification);
    });

    // Notification tapped
    PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
      console.log('[Push] Notification tapped:', action.notification);
    });

  } catch (e) {
    console.error('[Push] Init error:', e);
  }
}

async function saveTokenToSupabase(token: string) {
  try {
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return;

    const { Capacitor } = await import('@capacitor/core');
    const platform = Capacitor.getPlatform(); // 'ios' or 'android'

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
      console.error('[Push] Failed to save token:', error);
    } else {
      console.log('[Push] Token saved for user', user.id);
    }
  } catch (e) {
    console.error('[Push] saveToken error:', e);
  }
}

/** Call this after login so the token is always linked to the current user */
export async function linkPushTokenToCurrentUser() {
  if (!initialized) {
    await initPushNotifications();
    return;
  }
  // Re-fetch the current token and re-save with current user
  try {
    const { Capacitor } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) return;
    const { PushNotifications } = await import('@capacitor/push-notifications');
    // Re-register to get a fresh token event
    await PushNotifications.register();
  } catch { /* noop */ }
}

/** Remove this device's token on logout */
export async function unlinkPushToken() {
  try {
    const { Capacitor } = await import('@capacitor/core');
    if (!Capacitor.isNativePlatform()) return;

    const { PushNotifications } = await import('@capacitor/push-notifications');
    // Get current token and delete it
    PushNotifications.addListener('registration', async (token) => {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return;
      await supabase
        .from('device_tokens')
        .delete()
        .eq('user_id', user.id)
        .eq('token', token.value);
    });
    await PushNotifications.register();
    initialized = false;
  } catch { /* noop */ }
}
