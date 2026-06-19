import { useState, useEffect } from 'react';
import { useLanguage } from '@/i18n/LanguageContext';
import { useAuth } from '@/hooks/useAuth';
import { supabase } from '@/integrations/supabase/client';
import { BottomNav, driverNavItems } from '@/components/BottomNav';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Wallet, ArrowUpCircle, ArrowDownCircle, CreditCard, AlertCircle, CheckCircle2, Clock, MessageCircle, Send } from 'lucide-react';
import { Textarea } from '@/components/ui/textarea';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';

const WHATSAPP_SUPPORT = 'https://wa.me/201055330021';

const REVIEW_REASON_LABEL: Record<string, { en: string; ar: string }> = {
  late_pickup:          { en: 'Late pickup',            ar: 'تأخر الاستلام' },
  late_delivery:        { en: 'Late delivery',           ar: 'تأخر التوصيل' },
  no_insulated_bag:     { en: 'No insulated bag',        ar: 'لا توجد حقيبة عازلة' },
  order_not_delivered:  { en: 'Order not delivered',     ar: 'الطلب لم يُسلَّم' },
  order_damaged:        { en: 'Order damaged',            ar: 'الطلب تالف' },
  rider_unreachable:    { en: 'Rider unreachable',       ar: 'السائق لا يمكن الوصول إليه' },
  wrong_rider:          { en: 'Wrong rider',             ar: 'سائق خاطئ' },
  wrong_vehicle:        { en: 'Wrong vehicle',           ar: 'مركبة خاطئة' },
  wrong_plate:          { en: 'Wrong plate',             ar: 'لوحة خاطئة' },
  unprofessional:       { en: 'Unprofessional behaviour',ar: 'سلوك غير مهني' },
  pickup_not_followed:  { en: 'Pickup not followed',     ar: 'لم يتبع إجراءات الاستلام' },
  wrong_or_missing_item:{ en: 'Wrong/missing item',      ar: 'عنصر خاطئ / مفقود' },
  other:                { en: 'Other',                   ar: 'أخرى' },
};

const STATUS_META: Record<string, { labelEn: string; labelAr: string; color: string }> = {
  pending:           { labelEn: 'Under review',   labelAr: 'قيد المراجعة',     color: 'text-warning' },
  approved_full:     { labelEn: 'Approved — full',labelAr: 'موافق — كامل',     color: 'text-accent' },
  approved_partial:  { labelEn: 'Partial release',labelAr: 'إفراج جزئي',       color: 'text-accent' },
  approved_none:     { labelEn: 'Not approved',   labelAr: 'غير موافق',         color: 'text-destructive' },
  appealed:          { labelEn: 'Appealed',        labelAr: 'تمّ التظلّم',       color: 'text-primary' },
};

export default function DriverWallet() {
  const { t, lang } = useLanguage();
  const { user } = useAuth();
  const [driverProfile, setDriverProfile] = useState<any>(null);
  const [transactions, setTransactions] = useState<any[]>([]);
  const [earningsReviews, setEarningsReviews] = useState<any[]>([]);
  const [showTopUp, setShowTopUp] = useState(false);
  const [topUpAmount, setTopUpAmount] = useState('200');
  const [topUpMethod, setTopUpMethod] = useState<'instapay' | 'vodafone_cash'>('instapay');
  const [loading, setLoading] = useState(false);
  const [appealNotes, setAppealNotes] = useState<Record<string, string>>({});
  const [appealSubmitting, setAppealSubmitting] = useState<string | null>(null);
  const [appealSent, setAppealSent] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!user) return;
    supabase.from('driver_profiles').select('*').eq('user_id', user.id).maybeSingle()
      .then(({ data }) => { if (data) setDriverProfile(data); });
    supabase.from('driver_balance_transactions').select('*').eq('driver_user_id', user.id)
      .order('created_at', { ascending: false }).limit(50)
      .then(({ data }) => { if (data) setTransactions(data); });
    supabase.from('rider_earnings_review').select('*, deliveries(id)').eq('driver_user_id', user.id)
      .order('created_at', { ascending: false }).limit(20)
      .then(({ data }) => { if (data) setEarningsReviews(data); });
  }, [user?.id]);

  const submitAppeal = async (reviewId: string) => {
    const note = (appealNotes[reviewId] || '').trim();
    if (!note) { toast.error(lang === 'ar' ? 'يرجى كتابة سبب التظلم' : 'Please describe your appeal'); return; }
    setAppealSubmitting(reviewId);
    const { data, error } = await supabase.rpc('submit_earnings_appeal', { p_review_id: reviewId, p_note: note });
    setAppealSubmitting(null);
    if (error || data !== 'ok') {
      const msgs: Record<string, string> = {
        not_found: lang === 'ar' ? 'المراجعة غير موجودة' : 'Review not found',
        unauthorized: lang === 'ar' ? 'غير مصرح' : 'Unauthorized',
        already_resolved: lang === 'ar' ? 'تم البت في المراجعة بالفعل' : 'Review already resolved',
        appeal_already_reviewed: lang === 'ar' ? 'تمت مراجعة تظلمك بالفعل' : 'Appeal already reviewed',
        note_required: lang === 'ar' ? 'يرجى كتابة سبب التظلم' : 'Note required',
      };
      toast.error(msgs[data as string] || (error?.message ?? (lang === 'ar' ? 'خطأ' : 'Error')));
      return;
    }
    setAppealSent(prev => new Set([...prev, reviewId]));
    setEarningsReviews(prev => prev.map(r => r.id === reviewId ? { ...r, review_status: 'appealed', appeal_status: 'requested' } : r));
    toast.success(lang === 'ar' ? 'تم إرسال التظلم وسيتم مراجعته' : 'Appeal submitted — we will review it');
  };

  const requestTopUp = async () => {
    if (!user) return;
    const amount = parseFloat(topUpAmount);
    if (isNaN(amount) || amount < 200) {
      toast.error(t.driver.minTopUp);
      return;
    }
    setLoading(true);
    try {
      await supabase.from('driver_balance_transactions').insert({
        driver_user_id: user.id,
        type: 'top_up',
        amount,
        description: `Top-up via ${topUpMethod === 'instapay' ? 'InstaPay' : 'Vodafone Cash'} (pending confirmation)`,
      });
      toast.success(t.driver.topUpPending);
      setShowTopUp(false);
    } catch {
      toast.error(t.common.error);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-[100dvh] bg-background pb-nav safe-top">
      <div className="px-5 pt-6 pb-4">
        <h1 className="text-2xl font-bold">{t.nav.wallet}</h1>
      </div>

      {/* Balance Card */}
      {driverProfile && (() => {
        const underReviewTotal = earningsReviews
          .filter(r => r.review_status === 'pending' || r.review_status === 'appealed')
          .reduce((s: number, r: any) => s + Number(r.amount_under_review ?? 0), 0);
        const totalEarned = transactions
          .filter((tx: any) => ['delivery_earning', 'review_release'].includes(tx.type))
          .reduce((s: number, tx: any) => s + Number(tx.amount ?? 0), 0);
        return (
          <div className="mx-5 mb-6 bg-card rounded-2xl border border-border p-6 space-y-4">
            <div className="text-center">
              <Wallet className="w-8 h-8 mx-auto mb-2 text-accent" />
              <p className="text-3xl font-black">{driverProfile.balance} <span className="text-lg font-medium text-muted-foreground">{t.common.egp}</span></p>
              <p className="text-xs text-muted-foreground mt-1">{lang === 'ar' ? 'الرصيد المتاح للسحب' : 'Available to withdraw'}</p>
            </div>
            <div className="grid grid-cols-3 gap-3 pt-2 border-t border-border">
              <div className="text-center">
                <p className="text-[11px] text-muted-foreground mb-1">{lang === 'ar' ? 'قيد المراجعة' : 'Under review'}</p>
                <p className="text-base font-bold text-warning">{underReviewTotal.toFixed(2)}</p>
                <p className="text-[10px] text-muted-foreground">{t.common.egp}</p>
              </div>
              <div className="text-center border-x border-border">
                <p className="text-[11px] text-muted-foreground mb-1">{lang === 'ar' ? 'إجمالي المكتسب' : 'Total earned'}</p>
                <p className="text-base font-bold">{totalEarned.toFixed(2)}</p>
                <p className="text-[10px] text-muted-foreground">{t.common.egp}</p>
              </div>
              <div className="text-center">
                <p className="text-[11px] text-muted-foreground mb-1">{lang === 'ar' ? 'العمولة' : 'Commission'}</p>
                <p className="text-base font-bold">{driverProfile.commission_per_delivery}</p>
                <p className="text-[10px] text-muted-foreground">{t.common.egp}</p>
              </div>
            </div>
            <Button onClick={() => setShowTopUp(!showTopUp)} className="w-full h-12 font-bold rounded-xl gap-2">
              <CreditCard className="w-4 h-4" />
              {t.driver.topUp}
            </Button>
          </div>
        );
      })()}

      {/* Top Up Form */}
      {showTopUp && (
        <div className="mx-5 mb-6 bg-card rounded-2xl border border-border p-5 space-y-4">
          <Input
            type="number"
            min="200"
            value={topUpAmount}
            onChange={(e) => setTopUpAmount(e.target.value)}
            placeholder={t.driver.topUpAmount}
            className="h-12 text-base"
          />
          <p className="text-xs text-muted-foreground">{t.driver.minTopUp}</p>

          <div className="space-y-2">
            <label className="text-sm font-medium">{t.driver.topUpMethod}</label>
            <div className="grid grid-cols-2 gap-3">
              {([
                { type: 'instapay' as const, label: t.driver.instapay },
                { type: 'vodafone_cash' as const, label: t.driver.vodafoneCash },
              ]).map(({ type, label }) => (
                <button
                  key={type}
                  type="button"
                  onClick={() => setTopUpMethod(type)}
                  className={cn(
                    'p-3 rounded-xl border-2 transition-all text-sm font-medium',
                    topUpMethod === type
                      ? 'border-foreground bg-foreground text-background'
                      : 'border-border hover:border-muted-foreground'
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <Button onClick={requestTopUp} disabled={loading} className="w-full h-12 font-bold rounded-xl">
            {loading ? t.common.loading : t.driver.requestTopUp}
          </Button>
        </div>
      )}

      {/* Earnings Under Review */}
      {earningsReviews.length > 0 && (
        <div className="px-5 mb-6">
          <h2 className="text-sm font-semibold text-muted-foreground mb-3">
            {lang === 'ar' ? 'أرباح قيد المراجعة' : 'Earnings Under Review'}
          </h2>
          <div className="space-y-3">
            {earningsReviews.map((review: any) => {
              const meta = STATUS_META[review.review_status] ?? STATUS_META.pending;
              const reasonKey = review.review_reason as string;
              const reasonLabel = REVIEW_REASON_LABEL[reasonKey]
                ? (lang === 'ar' ? REVIEW_REASON_LABEL[reasonKey].ar : REVIEW_REASON_LABEL[reasonKey].en)
                : reasonKey;
              const isPending = review.review_status === 'pending' || review.review_status === 'appealed';
              return (
                <div key={review.id} className="bg-card rounded-xl border border-border p-4 space-y-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2">
                      {isPending
                        ? <Clock className="w-4 h-4 text-warning flex-shrink-0" />
                        : review.review_status === 'approved_none'
                          ? <AlertCircle className="w-4 h-4 text-destructive flex-shrink-0" />
                          : <CheckCircle2 className="w-4 h-4 text-accent flex-shrink-0" />
                      }
                      <span className={cn('text-sm font-semibold', meta.color)}>
                        {lang === 'ar' ? meta.labelAr : meta.labelEn}
                      </span>
                    </div>
                    <span className="text-[11px] text-muted-foreground">
                      {new Date(review.created_at).toLocaleDateString()}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <div>
                      <span className="text-muted-foreground">{lang === 'ar' ? 'المبلغ المُعلَّق' : 'Under review'}</span>
                      <p className="font-bold text-sm">{Number(review.amount_under_review).toFixed(2)} {t.common.egp}</p>
                    </div>
                    {review.final_approved_amount != null && (
                      <div>
                        <span className="text-muted-foreground">{lang === 'ar' ? 'المُفرَج عنه' : 'Released'}</span>
                        <p className="font-bold text-sm text-accent">{Number(review.final_approved_amount).toFixed(2)} {t.common.egp}</p>
                      </div>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">{lang === 'ar' ? 'السبب: ' : 'Reason: '}{reasonLabel}</p>
                  {review.resolution_notes && (
                    <p className="text-xs text-muted-foreground italic">"{review.resolution_notes}"</p>
                  )}
                  {isPending && !appealSent.has(review.id) && review.appeal_status !== 'requested' && review.appeal_status !== 'reviewed' && (
                    <div className="space-y-2 pt-1 border-t border-border">
                      <p className="text-xs font-semibold">
                        {lang === 'ar' ? 'تقديم تظلّم' : 'Submit an appeal'}
                      </p>
                      <Textarea
                        rows={2}
                        placeholder={lang === 'ar' ? 'اكتب سبب تظلمك...' : 'Describe your appeal…'}
                        value={appealNotes[review.id] || ''}
                        onChange={e => setAppealNotes(prev => ({ ...prev, [review.id]: e.target.value }))}
                        className="text-xs resize-none"
                      />
                      <Button
                        size="sm"
                        disabled={appealSubmitting === review.id}
                        onClick={() => submitAppeal(review.id)}
                        className="w-full h-9 rounded-lg font-bold gap-1.5"
                      >
                        <Send className="w-3 h-3" />
                        {appealSubmitting === review.id
                          ? (lang === 'ar' ? 'جارٍ الإرسال...' : 'Sending…')
                          : (lang === 'ar' ? 'إرسال التظلم' : 'Send appeal')}
                      </Button>
                    </div>
                  )}
                  {(appealSent.has(review.id) || review.appeal_status === 'requested') && (
                    <p className="text-xs text-primary font-semibold flex items-center gap-1.5 pt-1">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      {lang === 'ar' ? 'تم إرسال التظلم — سيتم مراجعته' : 'Appeal submitted — under review'}
                    </p>
                  )}
                  {isPending && (
                    <a
                      href={WHATSAPP_SUPPORT}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex items-center gap-2 text-xs text-muted-foreground mt-0.5"
                    >
                      <MessageCircle className="w-3 h-3" />
                      {lang === 'ar' ? 'دعم إضافي عبر واتساب' : 'Additional support via WhatsApp'}
                    </a>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Transactions */}
      <div className="px-5">
        <h2 className="text-sm font-semibold text-muted-foreground mb-3">{t.driver.transactions}</h2>
        {transactions.length === 0 ? (
          <div className="text-center py-12">
            <Wallet className="w-12 h-12 text-muted-foreground/30 mx-auto mb-3" />
            <p className="text-sm text-muted-foreground">{t.driver.noTransactions}</p>
          </div>
        ) : (
          <div className="space-y-2">
            {transactions.map((tx) => (
              <div key={tx.id} className="bg-card rounded-xl p-4 border border-border flex items-center gap-3">
                {tx.amount > 0 ? (
                  <ArrowUpCircle className="w-5 h-5 text-accent flex-shrink-0" />
                ) : (
                  <ArrowDownCircle className="w-5 h-5 text-destructive flex-shrink-0" />
                )}
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium truncate">{tx.description || tx.type}</p>
                  <p className="text-[10px] text-muted-foreground">
                    {new Date(tx.created_at).toLocaleDateString()} · {new Date(tx.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                  </p>
                </div>
                <p className={cn('text-sm font-bold', tx.amount > 0 ? 'text-accent' : 'text-destructive')}>
                  {tx.amount > 0 ? '+' : ''}{tx.amount} {t.common.egp}
                </p>
              </div>
            ))}
          </div>
        )}
      </div>

      <BottomNav items={driverNavItems} />
    </div>
  );
}
