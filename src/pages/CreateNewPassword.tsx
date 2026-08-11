import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useAuth } from "@/hooks/useAuth";
import { useLanguage } from "@/i18n/LanguageContext";
import { supabase } from "@/integrations/supabase/client";
import { toast } from "sonner";
import { Loader2, Eye, EyeOff, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";
import tawseelLogo from "@/assets/logo.svg";

export default function CreateNewPassword() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const { lang } = useLanguage();
  const isRTL = lang === "ar";

  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading) return;

    if (password.length < 8) {
      toast.error(isRTL ? "كلمة المرور يجب أن تكون 8 أحرف على الأقل" : "Password must be at least 8 characters");
      return;
    }
    if (password !== confirmPassword) {
      toast.error(isRTL ? "كلمات المرور غير متطابقة" : "Passwords do not match");
      return;
    }

    setLoading(true);
    try {
      const session = await supabase.auth.getSession();
      const token = session.data.session?.access_token;
      if (!token) throw new Error("No active session");

      const { data, error } = await supabase.functions.invoke("complete-forced-password-change", {
        body: { new_password: password },
      });

      if (error || data?.error) {
        throw new Error(data?.error || error?.message || "Failed to update password");
      }

      toast.success(isRTL ? "تم تحديث كلمة المرور بنجاح" : "Password updated successfully");

      // Re-sign-in with new password so the session reflects the new credentials.
      // Sessions were revoked by the edge function, so we must establish a fresh one.
      if (user?.email) {
        const { error: signInError } = await supabase.auth.signInWithPassword({ email: user.email, password });
        if (signInError) {
          toast.error(isRTL ? "تم تحديث كلمة المرور، يرجى تسجيل الدخول مجددًا" : "Password updated — please sign in again");
          window.location.replace('/#/auth');
          return;
        }
      }

      // Full page reload clears all React state (including mustChangePassword)
      // so RequireVerified never flashes the forced-change redirect again.
      window.location.replace('/#/');
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Something went wrong";
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className={cn("min-h-[100dvh] bg-background flex flex-col safe-top", isRTL && "rtl")}
      dir={isRTL ? "rtl" : "ltr"}
    >
      <div className="flex items-center justify-end px-4 pt-4 pb-2">
        <img src={tawseelLogo} alt="Tawseel" className="h-8 w-auto" />
        <div className="w-8" />
      </div>

      <div className="flex-1 flex items-center justify-center px-6 py-8">
        <div className="w-full max-w-sm space-y-6">
          <div className="text-center space-y-3">
            <div className="w-16 h-16 rounded-full bg-amber-100 flex items-center justify-center mx-auto">
              <ShieldCheck className="w-8 h-8 text-amber-600" />
            </div>
            <h1 className="text-2xl font-bold text-foreground">
              {isRTL ? "إنشاء كلمة مرور جديدة" : "Create New Password"}
            </h1>
            <p className="text-sm text-muted-foreground leading-relaxed">
              {isRTL
                ? "لأمان حسابك، يجب عليك إنشاء كلمة مرور جديدة قبل المتابعة."
                : "For your security, you must create a new password before continuing."}
            </p>
          </div>

          <form onSubmit={handleSubmit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="new-password">
                {isRTL ? "كلمة المرور الجديدة" : "New Password"}
              </Label>
              <div className="relative">
                <Input
                  id="new-password"
                  type={showPw ? "text" : "password"}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  required
                  minLength={8}
                  autoComplete="new-password"
                  className="h-12 pe-12"
                  placeholder={isRTL ? "٨ أحرف على الأقل" : "At least 8 characters"}
                />
                <button
                  type="button"
                  onClick={() => setShowPw(!showPw)}
                  className="absolute end-3 top-1/2 -translate-y-1/2 text-muted-foreground"
                >
                  {showPw ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
                </button>
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="confirm-password">
                {isRTL ? "تأكيد كلمة المرور" : "Confirm Password"}
              </Label>
              <Input
                id="confirm-password"
                type={showPw ? "text" : "password"}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
                minLength={8}
                autoComplete="new-password"
                className="h-12"
                placeholder={isRTL ? "أعد كتابة كلمة المرور" : "Re-enter your password"}
              />
            </div>

            <Button
              type="submit"
              disabled={loading}
              className="w-full h-12 text-base font-bold rounded-xl"
            >
              {loading
                ? <Loader2 className="w-5 h-5 animate-spin" />
                : (isRTL ? "حفظ كلمة المرور" : "Save Password")}
            </Button>
          </form>
        </div>
      </div>
    </div>
  );
}
