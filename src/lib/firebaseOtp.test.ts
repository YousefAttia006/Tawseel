import { describe, it, expect } from "vitest";
import { sendPhoneOtp, confirmPhoneOtp } from "./firebaseOtp";

// Firebase phone OTP was removed — auth now uses Supabase phone+password with a
// synthetic internal email. These functions are intentionally deprecated and must
// throw rather than attempt any Firebase call.
describe("firebaseOtp (deprecated)", () => {
  it("sendPhoneOtp throws — Firebase OTP is no longer used", async () => {
    await expect(sendPhoneOtp("+201000000000")).rejects.toThrow(/no longer used/i);
  });

  it("confirmPhoneOtp throws — Firebase OTP is no longer used", async () => {
    await expect(confirmPhoneOtp("vid", "123456")).rejects.toThrow(/no longer used/i);
  });
});
