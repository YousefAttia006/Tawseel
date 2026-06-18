import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { useSwipeBack } from "@/hooks/useSwipeBack";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { Loader2, ArrowLeft } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { useAuth } from "@/hooks/useAuth";
import { useLanguage } from "@/i18n/LanguageContext";
import { cn } from "@/lib/utils";
import { sendPhoneOtp, confirmPhoneOtp } from "@/lib/firebaseOtp";

const RESEND_COOLDOWN = 45;

const getErrorMessage = (error: unknown) => {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message?: unknown }).message || "");
  }
  return "";
};

export default function Verify() {
  const navigate = useNavigate();
  const { t, lang } = useLanguage();
  const isRTL = lang === "ar";
  const { signIn, signOut } = useAuth();
  const [params] = useSearchParams();

  const phone = params.get("phone") || "";
  const mode = params.get("mode") || "signup"; // "signup" | "forgot"

  useSwipeBack(async () => { await cancel(); });

  const [code, setCode] = useState("");
  const [loading, setLoading] = useState(false);
  const [resending, setResending] = useState(false);
  const [cooldown, setCooldown] = useState(RESEND_COOLDOWN);

  useEffect(() => {
    if (!phone) navigate("/auth", { replace: true });
  }, [phone, navigate]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setInterval(() => setCooldown((c) => Math.max(0, c - 1)), 1000);
    return () => clearInterval(timer);
  }, [cooldown]);

  const resendCode = async () => {
    if (resending || cooldown > 0) return;
    setResending(true);
    try {
      const verificationId = await sendPhoneOtp(phone);
      sessionStorage.setItem("firebase_verification_id", verificationId);
      toast.success(t.verify.resent);
      setCooldown(RESEND_COOLDOWN);
      setCode("");
    } catch (e: unknown) {
      const msg = getErrorMessage(e).toLowerCase();
      if (msg.includes("too many") || msg.includes("too-many")) {
        toast.error("Too many attempts. Please wait a few minutes.");
      } else {
        toast.error(t.verify.resendError);
      }
    } finally {
      setResending(false);
    }
  };

  const verify = async () => {
    if (code.length !== 6) return toast.error(t.verify.invalidOtp);
    setLoading(true);
    try {
      const verificationId = sessionStorage.getItem("firebase_verification_id") || "";
      if (!verificationId) throw new Error("Session expired. Please go back and request a new code.");

      // Confirm OTP with Firebase
      await confirmPhoneOtp(verificationId, code);

      if (mode === "signup") {
        // Firebase confirmed phone → now create the Supabase account
        const raw = sessionStorage.getItem("firebase_signup");
        if (!raw) throw new Error("Signup data lost. Please start again.");
        const { phone: signupPhone, fullName, password, role } = JSON.parse(raw) as {
          phone: string; fullName: string; password: string; role: "store" | "driver";
        };

        const syntheticEmail = `${signupPhone.replace(/^\+/, "")}@users.tawseel.app`;

        const { data, error } = await supabase.functions.invoke("signup-user", {
          body: { email: syntheticEmail, password, fullName, phone: signupPhone, role },
        });

        if (error || data?.error) {
          const errMsg = String(data?.error || getErrorMessage(error) || "Signup failed");
          if (errMsg.includes("user_already_exists")) {
            toast.error("Account already exists. Please sign in.");
            navigate("/auth", { replace: true });
            return;
          }
          throw new Error(errMsg);
        }

        // Sign in to Supabase with the just-created account
        await signIn(syntheticEmail, password);

        sessionStorage.removeItem("firebase_signup");
        sessionStorage.removeItem("firebase_verification_id");
        localStorage.setItem(`otp_verified_${data.user_id}`, "1");

        toast.success(t.verify.success);
        if (role === "store") navigate("/store", { replace: true });
        else navigate("/driver/onboarding", { replace: true });
        return;
      }

      // mode === "forgot" — phone verified, navigate to password reset
      sessionStorage.setItem("firebase_phone_verified", phone);
      sessionStorage.removeItem("firebase_verification_id");
      navigate(`/forgot-password?step=password&phone=${encodeURIComponent(phone)}`, { replace: true });
    } catch (e: unknown) {
      const msg = getErrorMessage(e);
      const normalized = msg.toLowerCase();
      if (normalized.includes("invalid") || normalized.includes("wrong") || normalized.includes("mismatch")) {
        toast.error("Wrong code. Please check the SMS and try again.");
      } else if (normalized.includes("expired")) {
        toast.error("Code expired. Tap 'Resend' to get a new one.");
      } else {
        toast.error(msg || "Verification failed. Please try again.");
      }
    } finally {
      setLoading(false);
    }
  };

  const cancel = async () => {
    sessionStorage.removeItem("firebase_signup");
    sessionStorage.removeItem("firebase_verification_id");
    await signOut();
    navigate("/auth", { replace: true });
  };

  return (
    <div
      className={cn("min-h-[100dvh] bg-background flex flex-col px-6 safe-top pb-8", isRTL && "rtl")}
      dir={isRTL ? "rtl" : "ltr"}
    >
      <div className="flex items-center gap-3 mb-6 pt-4">
        <button onClick={cancel} aria-label={t.common.back} className="icon-btn">
          <ArrowLeft className={cn("w-5 h-5", isRTL && "rotate-180")} />
        </button>
        <span className="text-sm text-muted-foreground">{t.common.back}</span>
      </div>

      <div className="max-w-sm w-full mx-auto space-y-6">
        <div className="space-y-2 text-center">
          <h1 className="text-2xl font-bold">{t.verify.title}</h1>
          <p className="text-sm text-muted-foreground">
            {t.verify.subtitle}
            {phone && <span className="block mt-1 font-medium text-foreground">{phone}</span>}
          </p>
        </div>

        <div className="space-y-4">
          <div className="space-y-2">
            <Label>{t.verify.title}</Label>
            <Input
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))}
              className="h-14 text-center tracking-[0.5em] text-2xl font-bold"
              autoFocus
            />
          </div>

          <Button onClick={verify} disabled={loading || code.length !== 6} className="w-full h-12 rounded-xl font-bold">
            {loading ? <Loader2 className="w-5 h-5 animate-spin" /> : t.verify.verifyButton}
          </Button>

          <div className="text-center text-sm text-muted-foreground">
            {t.verify.didntReceive}{" "}
            {cooldown > 0 ? (
              <span className="text-muted-foreground">{t.verify.resendIn} {cooldown}s</span>
            ) : (
              <button type="button" onClick={resendCode} disabled={resending} className="text-accent font-semibold">
                {t.verify.resendButton}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
