import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Mock the Firebase web init (side-effect import) ──
vi.mock("@/lib/firebase", () => ({}));

// ── Mock the Capacitor Firebase Auth plugin ──
type Listener = (event: unknown) => void;
const listeners: Record<string, Listener[]> = {};
const signInMock = vi.fn();
const confirmMock = vi.fn();

vi.mock("@capacitor-firebase/authentication", () => ({
  FirebaseAuthentication: {
    addListener: (eventName: string, fn: Listener) => {
      (listeners[eventName] ||= []).push(fn);
      return Promise.resolve({ remove: () => {} });
    },
    signInWithPhoneNumber: (...args: unknown[]) => signInMock(...args),
    confirmVerificationCode: (...args: unknown[]) => confirmMock(...args),
  },
}));

const emit = (eventName: string, event: unknown) =>
  (listeners[eventName] || []).forEach((fn) => fn(event));

import { sendPhoneOtp, confirmPhoneOtp } from "./firebaseOtp";

beforeEach(() => {
  Object.keys(listeners).forEach((k) => delete listeners[k]);
  signInMock.mockReset();
  confirmMock.mockReset();
});

describe("sendPhoneOtp", () => {
  // This is the exact scenario that produced "undefined is not an object
  // (evaluating 'D.verificationId')": on iOS/Android native, signInWithPhoneNumber
  // resolves with void/undefined and the id arrives via the phoneCodeSent event.
  it("NATIVE: resolves from phoneCodeSent event AND never throws when signIn resolves undefined", async () => {
    // The original bug: signInWithPhoneNumber resolves undefined on native and the
    // old code read result.verificationId unconditionally -> threw a TypeError that
    // surfaced as the uncaught "undefined is not an object (evaluating 'D.verificationId')"
    // error. Capture any unhandled rejection from that .then chain.
    const unhandled: unknown[] = [];
    const onUnhandled = (e: PromiseRejectionEvent | { reason?: unknown }) =>
      unhandled.push((e as { reason?: unknown }).reason ?? e);
    process.on("unhandledRejection", onUnhandled);

    signInMock.mockResolvedValue(undefined); // native returns Promise<void>
    const p = sendPhoneOtp("+201093363030");
    // let the signIn().then microtask run (this is where the old code crashed)
    await new Promise((r) => setTimeout(r, 0));
    emit("phoneCodeSent", { verificationId: "VID_NATIVE_123" });
    await expect(p).resolves.toBe("VID_NATIVE_123");

    // drain microtasks so any unhandled rejection is delivered
    await new Promise((r) => setTimeout(r, 0));
    process.off("unhandledRejection", onUnhandled);
    const typeErrors = unhandled.filter(
      (e) => e instanceof TypeError || /verificationId/.test(String(e)),
    );
    expect(typeErrors).toEqual([]);
  });

  it("WEB: resolves with verificationId returned directly by the promise", async () => {
    signInMock.mockResolvedValue({ verificationId: "VID_WEB_456" });
    await expect(sendPhoneOtp("+201093363030")).resolves.toBe("VID_WEB_456");
  });

  it("rejects with a message when phoneVerificationFailed fires (e.g. bad APNs / too many requests)", async () => {
    signInMock.mockResolvedValue(undefined);
    const p = sendPhoneOtp("+201093363030");
    await Promise.resolve();
    emit("phoneVerificationFailed", { message: "too-many-requests" });
    await expect(p).rejects.toThrow("too-many-requests");
  });

  it("rejects if the plugin call itself throws", async () => {
    signInMock.mockRejectedValue(new Error("network"));
    await expect(sendPhoneOtp("+201093363030")).rejects.toThrow("network");
  });
});

describe("confirmPhoneOtp", () => {
  it("forwards verificationId + code to the plugin", async () => {
    confirmMock.mockResolvedValue(undefined);
    await confirmPhoneOtp("VID_NATIVE_123", "123456");
    expect(confirmMock).toHaveBeenCalledWith({
      verificationId: "VID_NATIVE_123",
      verificationCode: "123456",
    });
  });
});
