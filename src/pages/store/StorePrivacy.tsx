import { useSwipeBack } from '@/hooks/useSwipeBack';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import { useLanguage } from '@/i18n/LanguageContext';

const privacyAr = `سياسة الخصوصية — توصيل
آخر تحديث: يونيو 2026

مقدمة
تصف سياسة الخصوصية هذه كيفية جمع تطبيق توصيل ("توصيل"، "نحن") للمعلومات واستخدامها وحمايتها عند استخدامك لتطبيقنا.

المعلومات التي نجمعها
نجمع المعلومات التالية عند استخدامك للتطبيق:

• معلومات الحساب: الاسم الكامل ورقم الهاتف ومعلومات المتجر.
• بيانات الموقع: الموقع الجغرافي أثناء استخدام التطبيق فقط (WhenInUse) لتحديد نقاط الاستلام والتسليم.
• بيانات الطلبات: تفاصيل الطلبات بما تشمل العناوين والأسعار والحالة.
• معلومات الدفع: تُعالج بيانات البطاقات عبر Paymob ولا نخزنها مباشرةً على خوادمنا.
• سجلات الاستخدام: الأنشطة داخل التطبيق لأغراض تشغيلية وأمنية.

كيف نستخدم معلوماتك
نستخدم البيانات المجموعة للأغراض التالية:
• معالجة الطلبات وتنسيق التوصيل بين المتاجر والسائقين.
• إرسال إشعارات تتعلق بحالة طلباتك.
• تحسين جودة الخدمة وحل المشكلات التقنية.
• الامتثال للمتطلبات القانونية والتنظيمية.

مشاركة المعلومات
لا نبيع بياناتك الشخصية لأي طرف ثالث. قد نشارك المعلومات في الحالات التالية:
• مع سائقي التوصيل لإتمام عملية التوصيل (الاسم ورقم التواصل وعنوان التسليم فقط).
• مع Paymob لمعالجة المدفوعات بشكل آمن.
• عند وجود التزام قانوني أو طلب من جهة حكومية مختصة.

حفظ البيانات
نحتفظ ببياناتك طوال فترة نشاط حسابك. عند حذف حسابك يتم حذف جميع بياناتك الشخصية من أنظمتنا خلال 30 يوماً مع الاحتفاظ بالسجلات المالية اللازمة للالتزامات القانونية.

حقوقك
يحق لك في أي وقت:
• الاطلاع على البيانات التي نحتفظ بها عنك.
• تصحيح أي بيانات غير دقيقة.
• طلب حذف حسابك وبياناتك عبر إعدادات التطبيق.
• الاعتراض على طريقة معالجة بياناتك.

أمان البيانات
نطبق إجراءات أمنية تقنية وتنظيمية مناسبة لحماية بياناتك من الوصول غير المصرح به أو الفقدان أو الإفصاح.

خصوصية الأطفال
تطبيق توصيل غير مخصص لمن هم دون سن 18 عاماً ولا نجمع عن قصد بيانات من الأطفال.

التواصل معنا
للاستفسارات المتعلقة بالخصوصية يرجى التواصل معنا:
البريد الإلكتروني: support@tawseel.app`;

const privacyEn = `Privacy Policy — Tawseel
Last updated: June 2026

Introduction
This Privacy Policy describes how Tawseel ("Tawseel", "we", "us") collects, uses, and protects your information when you use our app.

Information We Collect
We collect the following information when you use the app:

• Account information: Full name, phone number, and store details.
• Location data: Geographic location while the app is in use (WhenInUse only) to identify pickup and dropoff points.
• Order data: Order details including addresses, prices, and status.
• Payment information: Card data is processed through Paymob and is not stored directly on our servers.
• Usage logs: In-app activity for operational and security purposes.

How We Use Your Information
We use collected data for the following purposes:
• Processing orders and coordinating delivery between stores and drivers.
• Sending notifications related to your order status.
• Improving service quality and resolving technical issues.
• Complying with legal and regulatory requirements.

Sharing of Information
We do not sell your personal data to any third party. We may share information in the following cases:
• With delivery drivers to complete deliveries (name, contact number, and delivery address only).
• With Paymob to securely process payments.
• When required by law or a competent governmental authority.

Data Retention
We retain your data for as long as your account is active. When you delete your account, all your personal data is deleted from our systems within 30 days, while financial records required for legal obligations are retained separately.

Your Rights
You may at any time:
• Access the data we hold about you.
• Correct any inaccurate data.
• Request deletion of your account and data through the app settings.
• Object to how your data is processed.

Data Security
We apply appropriate technical and organizational security measures to protect your data from unauthorized access, loss, or disclosure.

Children's Privacy
Tawseel is not intended for users under 18 years of age and we do not knowingly collect data from children.

Contact Us
For privacy-related inquiries, please contact us:
Email: support@tawseel.app`;

export default function StorePrivacy() {
  const { lang, dir } = useLanguage();
  const navigate = useNavigate();
  useSwipeBack();
  const BackIcon = dir === 'rtl' ? ArrowRight : ArrowLeft;

  return (
    <div className="min-h-[100dvh] bg-background safe-top">
      <div className="px-5 pt-6 pb-4 flex items-center gap-3">
        <button onClick={() => navigate(-1)} className="icon-btn -ms-2">
          <BackIcon className="w-5 h-5" />
        </button>
        <h1 className="text-lg font-bold">{lang === 'ar' ? 'سياسة الخصوصية' : 'Privacy Policy'}</h1>
      </div>
      <div className="px-5 pb-8">
        <div className="bg-card rounded-xl p-5 border border-border">
          <pre className="whitespace-pre-wrap text-sm leading-relaxed text-foreground font-[inherit]">
            {lang === 'ar' ? privacyAr : privacyEn}
          </pre>
        </div>
      </div>
    </div>
  );
}
