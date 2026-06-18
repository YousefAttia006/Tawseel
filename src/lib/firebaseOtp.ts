// Firebase phone OTP removed — authentication uses Supabase synthetic email strategy.
export async function sendPhoneOtp(_phoneNumber: string): Promise<string> {
  throw new Error("Firebase OTP is no longer used. Contact support to recover your account.");
}

export async function confirmPhoneOtp(_verificationId: string, _code: string): Promise<void> {
  throw new Error("Firebase OTP is no longer used.");
}
