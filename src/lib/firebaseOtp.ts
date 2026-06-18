import "@/lib/firebase"; // ensure Firebase web app is initialized
import { FirebaseAuthentication } from "@capacitor-firebase/authentication";

/**
 * Sends an SMS OTP via Firebase Phone Auth and resolves with the verificationId.
 *
 * Handles BOTH platforms transparently:
 *  - iOS/Android native: `signInWithPhoneNumber` resolves with an empty object and
 *    delivers the verificationId asynchronously through the `phoneCodeSent` event.
 *  - Web: `signInWithPhoneNumber` resolves directly with `{ verificationId }`.
 *
 * The UX is the same as Twilio: an SMS arrives and the user types the 6-digit code
 * in-app. No web page / reCAPTCHA redirect (provided APNs is configured on iOS).
 */
export async function sendPhoneOtp(phoneNumber: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const handles: Array<Promise<{ remove: () => void }>> = [];

    const cleanup = () => {
      handles.forEach((h) => h.then((x) => x.remove()).catch(() => {}));
    };

    const succeed = (verificationId: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(verificationId);
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    // Native path: verificationId arrives via event
    handles.push(
      FirebaseAuthentication.addListener("phoneCodeSent", (event) => {
        succeed(event.verificationId ?? "");
      }),
    );

    // Native path: verification failure arrives via event
    handles.push(
      FirebaseAuthentication.addListener("phoneVerificationFailed", (event) => {
        fail(new Error((event as { message?: string }).message ?? "Phone verification failed"));
      }),
    );

    // Kick off the request. On web this resolves with the verificationId directly;
    // on native it resolves empty and the event listeners above take over.
    FirebaseAuthentication.signInWithPhoneNumber({ phoneNumber })
      .then((result) => {
        if (result?.verificationId) succeed(result.verificationId);
      })
      .catch((err) => fail(err));
  });
}

/** Confirms the 6-digit SMS code against the verificationId from sendPhoneOtp. */
export async function confirmPhoneOtp(verificationId: string, verificationCode: string): Promise<void> {
  await FirebaseAuthentication.confirmVerificationCode({ verificationId, verificationCode });
}
