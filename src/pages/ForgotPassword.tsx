import { useNavigate } from "react-router-dom";
import { useLanguage } from "@/i18n/LanguageContext";
import { ArrowLeft, Phone, MessageCircle } from "lucide-react";
import { cn } from "@/lib/utils";
import tawseelLogo from "@/assets/logo.svg";

const SUPPORT_PHONE = "+201055330021";
const WHATSAPP_MESSAGE = "I forgot my Tawseel account password and need help recovering my account.";

export default function ForgotPassword() {
  const navigate = useNavigate();
  const { lang } = useLanguage();
  const isRTL = lang === "ar";

  return (
    <div
      className={cn("min-h-[100dvh] bg-background flex flex-col safe-top", isRTL && "rtl")}
      dir={isRTL ? "rtl" : "ltr"}
    >
      <div className="flex items-center justify-between px-4 pt-4 pb-2">
        <button
          onClick={() => navigate(-1)}
          className="flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground transition-colors"
        >
          <ArrowLeft className={cn("w-4 h-4", isRTL && "rotate-180")} />
          {isRTL ? "رجوع" : "Back"}
        </button>
        <img src={tawseelLogo} alt="Tawseel" className="h-8 w-auto" />
        <div className="w-16" />
      </div>

      <div className="flex-1 flex items-center justify-center px-6 py-8">
        <div className="w-full max-w-sm space-y-8 text-center">
          <div className="space-y-3">
            <div className="w-16 h-16 rounded-full bg-primary/10 flex items-center justify-center mx-auto">
              <Phone className="w-8 h-8 text-primary" />
            </div>
            <h1 className="text-2xl font-bold text-foreground">
              {isRTL ? "نسيت كلمة المرور؟" : "Forgot your password?"}
            </h1>
            <p className="text-sm text-muted-foreground leading-relaxed">
              {isRTL
                ? "تواصل مع فريق دعم تواصل واذكر اسمك ورقم هاتفك المسجل حتى نتمكن من مساعدتك في استرداد حسابك."
                : "Contact Tawseel support with your name and registered phone number and our team will help you recover your account."}
            </p>
          </div>

          <div className="space-y-3">
            <a
              href={`tel:${SUPPORT_PHONE}`}
              className="flex items-center justify-center gap-3 w-full px-5 py-3.5 rounded-xl bg-primary text-primary-foreground font-bold text-base hover:bg-primary/90 transition-colors"
            >
              <Phone className="w-5 h-5" />
              {isRTL ? "اتصل بالدعم" : "Call Support"}
            </a>

            <a
              href={`https://wa.me/${SUPPORT_PHONE.replace("+", "")}?text=${encodeURIComponent(WHATSAPP_MESSAGE)}`}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center justify-center gap-3 w-full px-5 py-3.5 rounded-xl bg-[#25D366] text-white font-bold text-base hover:bg-[#1EBE59] transition-colors"
            >
              <MessageCircle className="w-5 h-5" />
              {isRTL ? "تواصل عبر واتساب" : "Contact through WhatsApp"}
            </a>
          </div>

          <p className="text-xs text-muted-foreground">
            {isRTL
              ? "سيتحقق فريق الدعم من هويتك قبل إعادة تعيين كلمة المرور."
              : "Our support team will verify your identity before resetting your password."}
          </p>
        </div>
      </div>
    </div>
  );
}
