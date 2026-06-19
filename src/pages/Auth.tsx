import { useState } from "react";
import tawseelLogo from "@/assets/logo.svg";
import { useNavigate } from "react-router-dom";
import { useAuth } from "@/hooks/useAuth";
import { useLanguage } from "@/i18n/LanguageContext";
import { LanguageToggle } from "@/components/LanguageToggle";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import { motion } from "framer-motion";
import { cn } from "@/lib/utils";
import { Loader2, Store, Bike, Eye, EyeOff } from "lucide-react";
import { supabase } from "@/integrations/supabase/client";
import { normalizeEgyptianPhone, toLatinDigits, phoneToSyntheticEmail, isValidEgyptianMobile } from "@/lib/phoneUtils";

type Mode = "login" | "signup";

const getErrorMessage = (error: unknown) => {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message?: unknown }).message || "");
  }
  return "";
};

export default function Auth() {
  const { t, lang } = useLanguage();
  const { signIn, signUp } = useAuth();
  const navigate = useNavigate();
  const isRTL = lang === "ar";

  const [mode, setMode] = useState<Mode>("login");
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [fullName, setFullName] = useState("");
  const [selectedRole, setSelectedRole] = useState<"store" | "driver">("store");
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [duplicatePhone, setDuplicatePhone] = useState(false);

  const withTimeout = async <T,>(p: PromiseLike<T>, ms: number): Promise<T | null> => {
    let timer: number | undefined;
    try {
      return await Promise.race<T | null>([
        Promise.resolve(p) as Promise<T>,
        new Promise<null>((resolve) => { timer = window.setTimeout(() => resolve(null), ms); }),
      ]);
    } finally {
      if (timer) window.clearTimeout(timer);
    }
  };

  const routeAfterAuth = async (userId: string, fallbackRole?: "store" | "driver") => {
    let resolvedRole: "store" | "driver" | "admin" | null = null;

    const roleChecks = await Promise.all(
      (["admin", "driver", "store"] as const).map(async (candidate) => {
        const res = await withTimeout(
          supabase.rpc("has_role", { _user_id: userId, _role: candidate }),
          3000
        ).catch(() => null);
        return res?.data ? candidate : null;
      }),
    );

    resolvedRole = roleChecks.find(Boolean) ?? null;
    if (!resolvedRole && fallbackRole) resolvedRole = fallbackRole;

    if (resolvedRole === "admin") { navigate("/admin", { replace: true }); return; }
    if (resolvedRole === "store") { navigate("/store", { replace: true }); return; }

    if (resolvedRole === "driver") {
      const res = await withTimeout(
        supabase.from("driver_profiles").select("onboarding_completed, approval_status").eq("user_id", userId).maybeSingle(),
        3000
      ).catch(() => null);
      const profile = res?.data;
      if (!profile || !profile.onboarding_completed) { navigate("/driver/onboarding", { replace: true }); return; }
      if (profile.approval_status === "pending" || profile.approval_status === "rejected") { navigate("/driver/status", { replace: true }); return; }
      navigate("/driver", { replace: true });
      return;
    }

    navigate("/", { replace: true });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;
    setLoading(true);
    setDuplicatePhone(false);

    try {
      if (!phone.trim()) throw new Error("Please enter your phone number");
      const normalizedPhone = normalizeEgyptianPhone(phone.trim());
      if (!isValidEgyptianMobile(normalizedPhone)) {
        throw new Error("Please enter a valid Egyptian mobile number (010, 011, 012, or 015)");
      }
      const syntheticEmail = phoneToSyntheticEmail(normalizedPhone);

      // ── LOGIN ───────────────────────────────────────────────────────────
      if (mode === "login") {
        const data = await signIn(syntheticEmail, password);
        const userId = data.user?.id;
        if (!userId) throw new Error("Login failed");
        toast.success("Welcome back!");
        const metadataRole = data.user?.user_metadata?.selected_role;
        await withTimeout(
          routeAfterAuth(userId, metadataRole === "store" || metadataRole === "driver" ? metadataRole : undefined),
          5000
        );
        return;
      }

      // ── SIGNUP ──────────────────────────────────────────────────────────
      if (!fullName.trim()) throw new Error("Please enter your full name");
      if (password.length < 8) throw new Error(isRTL ? "كلمة المرور يجب أن تكون 8 أحرف على الأقل" : "Password must be at least 8 characters");
      if (password !== confirmPassword) throw new Error("Passwords do not match");

      const data = await signUp(syntheticEmail, password, fullName.trim(), normalizedPhone, selectedRole);
      const userId = data?.user?.id;
      if (!userId) throw new Error("Account creation failed. Please try again.");

      toast.success("Account created!");
      await withTimeout(routeAfterAuth(userId, selectedRole), 5000);
    } catch (err: unknown) {
      let msg = getErrorMessage(err) || "Something went wrong. Please try again.";
      const normalized = msg.toLowerCase();

      if (normalized.includes("phone_already_registered") || normalized.includes("user_already_exists")) {
        setDuplicatePhone(true);
        setLoading(false);
        return;
      }
      if (normalized.includes("invalid login credentials")) {
        msg = "Wrong phone number or password.";
      } else if (normalized.includes("failed to send a request") || normalized.includes("edge function returned a non-2xx")) {
        msg = "Could not reach the service. Please try again in a moment.";
      } else if (normalized.includes("too-many-requests") || normalized.includes("too many")) {
        msg = "Too many attempts. Please wait a few minutes and try again.";
      }
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  };

  // ── Duplicate phone error UI ─────────────────────────────────────────────
  if (duplicatePhone) {
    return (
      <div className={cn("min-h-[100dvh] bg-background flex flex-col safe-top", isRTL && "rtl")} dir={isRTL ? "rtl" : "ltr"}>
        <div className="flex items-center justify-between px-4 pt-4">
          <LanguageToggle />
          <img src={tawseelLogo} alt="Tawseel" className="h-10 w-auto" />
          <div className="w-10" />
        </div>
        <div className="flex-1 flex items-center justify-center px-6 py-8">
          <motion.div
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            className="w-full max-w-sm space-y-6 text-center"
          >
            <div className="space-y-2">
              <h2 className="text-xl font-bold text-foreground">
                {isRTL ? "رقم الهاتف مسجل بالفعل" : "Phone number already registered"}
              </h2>
              <p className="text-sm text-muted-foreground leading-relaxed">
                {isRTL
                  ? "هذا الرقم مسجل بالفعل في تواصل. يرجى تسجيل الدخول أو التواصل مع الدعم إذا نسيت كلمة المرور."
                  : "This phone number is already registered. Please log in or contact Tawseel support if you forgot your password."}
              </p>
            </div>
            <div className="space-y-3">
              <Button
                className="w-full h-12 text-base font-bold rounded-xl"
                onClick={() => { setDuplicatePhone(false); setMode("login"); }}
              >
                {isRTL ? "تسجيل الدخول" : "Log in"}
              </Button>
              <Button
                variant="outline"
                className="w-full h-12 text-base font-semibold rounded-xl"
                onClick={() => navigate("/forgot-password")}
              >
                {isRTL ? "نسيت كلمة المرور" : "Forgot password"}
              </Button>
              <button
                type="button"
                className="text-sm text-accent font-semibold w-full"
                onClick={() => { setDuplicatePhone(false); setPhone(""); }}
              >
                {isRTL ? "استخدام رقم آخر" : "Use another phone number"}
              </button>
            </div>
          </motion.div>
        </div>
      </div>
    );
  }

  return (
    <div className={cn("min-h-[100dvh] bg-background flex flex-col safe-top", isRTL && "rtl")} dir={isRTL ? "rtl" : "ltr"}>
      <div className="flex items-center justify-between px-4 pt-4">
        <LanguageToggle />
        <img src={tawseelLogo} alt="Tawseel" className="h-10 w-auto" />
        <div className="w-10" />
      </div>

      <div className="flex-1 flex items-center justify-center px-6 py-8">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.4 }}
          className="w-full max-w-sm space-y-6"
        >
          <div className="text-center space-y-1">
            <h2 className="text-2xl font-bold text-foreground">{mode === "login" ? t.auth.login : t.auth.signup}</h2>
          </div>

          <div className="flex rounded-xl bg-secondary p-1 gap-1">
            {(["login", "signup"] as Mode[]).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => { setMode(m); setDuplicatePhone(false); }}
                className={cn(
                  "flex-1 py-2.5 rounded-lg text-sm font-semibold transition-all",
                  mode === m ? "bg-primary text-primary-foreground shadow-sm" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {m === "login" ? t.auth.login : t.auth.signup}
              </button>
            ))}
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="phone" className="text-sm font-medium">{t.auth.phone}</Label>
              <div className="flex h-12 items-center rounded-xl border border-input bg-card shadow-sm overflow-hidden focus-within:ring-2 focus-within:ring-primary">
                <span className="flex h-full items-center px-3 bg-secondary text-muted-foreground text-sm font-semibold border-r border-input select-none shrink-0">
                  +20
                </span>
                <input
                  id="phone"
                  type="tel"
                  inputMode="numeric"
                  value={phone}
                  onChange={(e) => setPhone(toLatinDigits(e.target.value).replace(/\D/g, ""))}
                  required
                  autoComplete="tel"
                  placeholder="01012345678"
                  className="flex-1 h-full px-3 bg-transparent text-base outline-none"
                />
              </div>
            </div>

            {mode === "signup" && (
              <motion.div
                key="signup-fields"
                initial={{ opacity: 0, height: 0 }}
                animate={{ opacity: 1, height: "auto" }}
                className="space-y-4 overflow-hidden"
              >
                <div className="space-y-2">
                  <Label htmlFor="fullName" className="text-sm font-medium">{t.auth.fullName}</Label>
                  <Input id="fullName" value={fullName} onChange={(e) => setFullName(e.target.value)} required autoComplete="name" className="h-12" />
                </div>

                <div className="space-y-2">
                  <Label className="text-sm font-medium">{t.auth.selectRole}</Label>
                  <div className="flex gap-3">
                    {[
                      { value: "store" as const, label: t.auth.store, icon: Store },
                      { value: "driver" as const, label: t.auth.driver, icon: Bike },
                    ].map(({ value, label, icon: Icon }) => (
                      <button
                        key={value}
                        type="button"
                        onClick={() => setSelectedRole(value)}
                        className={cn(
                          "flex-1 flex flex-col items-center gap-2 p-4 rounded-xl border-2 transition-all",
                          selectedRole === value ? "border-accent bg-accent/10 text-accent" : "border-border bg-secondary text-muted-foreground hover:border-accent/50",
                        )}
                      >
                        <Icon className="w-6 h-6" />
                        <span className="text-xs font-semibold">{label}</span>
                      </button>
                    ))}
                  </div>
                </div>
              </motion.div>
            )}

            <div className="space-y-2">
              <Label htmlFor="password" className="text-sm font-medium">{t.auth.password}</Label>
              <div className="relative">
                <Input
                  id="password"
                  type={showPassword ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  minLength={6}
                  autoComplete={mode === "login" ? "current-password" : "new-password"}
                  className="h-12 pe-12"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute end-3 top-1/2 -translate-y-1/2 text-muted-foreground"
                  aria-label={showPassword ? "Hide password" : "Show password"}
                >
                  {showPassword ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                </button>
              </div>
              {mode === "login" && (
                <button type="button" onClick={() => navigate("/forgot-password")} className="text-xs text-accent font-semibold mt-1">
                  {t.auth.forgotPassword}
                </button>
              )}
            </div>

            {mode === "signup" && (
              <div className="space-y-2">
                <Label htmlFor="confirmPassword" className="text-sm font-medium">
                  {isRTL ? "تأكيد كلمة المرور" : "Confirm Password"}
                </Label>
                <Input
                  id="confirmPassword"
                  type={showPassword ? "text" : "password"}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  required
                  minLength={6}
                  autoComplete="new-password"
                  className="h-12"
                />
              </div>
            )}

            <Button type="submit" disabled={loading} className="w-full h-12 text-base font-bold rounded-xl">
              {loading ? <Loader2 className="w-5 h-5 animate-spin" /> : mode === "login" ? t.auth.login : t.auth.signup}
            </Button>
          </form>

          <p className="text-center text-sm text-muted-foreground">
            {mode === "login" ? t.auth.noAccount : t.auth.hasAccount}{" "}
            <button type="button" onClick={() => setMode(mode === "login" ? "signup" : "login")} className="text-accent font-semibold">
              {mode === "login" ? t.auth.signup : t.auth.login}
            </button>
          </p>
        </motion.div>
      </div>
    </div>
  );
}
