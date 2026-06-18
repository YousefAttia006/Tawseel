import { useSwipeBack } from '@/hooks/useSwipeBack';
import { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useLanguage } from '@/i18n/LanguageContext';
import { useAuth } from '@/hooks/useAuth';
import { supabase } from '@/integrations/supabase/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { EGYPT_BANKS } from '@/lib/egyptBanks';
import { Wallet, CreditCard, Building2, Loader2, Search, Globe } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';

type PayoutMethod = 'instapay' | 'ewallet' | 'bank';

export default function DriverPayoutSetup() {
  const { t, lang, setLang, dir } = useLanguage();
  const { user } = useAuth();
  const navigate = useNavigate();
  useSwipeBack();

  const [method, setMethod] = useState<PayoutMethod | null>(null);
  const [instapayNumber, setInstapayNumber] = useState('');
  const [instapayName, setInstapayName] = useState('');
  const [ewalletNumber, setEwalletNumber] = useState('');
  const [ewalletName, setEwalletName] = useState('');
  const [bankName, setBankName] = useState('');
  const [bankAccount, setBankAccount] = useState('');
  const [bankReceiver, setBankReceiver] = useState('');
  const [bankSearch, setBankSearch] = useState('');
  const [showBankDropdown, setShowBankDropdown] = useState(false);
  const [saving, setSaving] = useState(false);
  const [existingPayout, setExistingPayout] = useState<any>(null);
  const [loadingExisting, setLoadingExisting] = useState(true);
  const [editing, setEditing] = useState(false);

  const filteredBanks = useMemo(() => {
    if (!bankSearch) return EGYPT_BANKS;
    return EGYPT_BANKS.filter(b => b.toLowerCase().includes(bankSearch.toLowerCase()));
  }, [bankSearch]);

  // Load existing payout method if any
  useEffect(() => {
    if (!user) return;
    supabase.from('driver_payout_methods').select('*').eq('driver_user_id', user.id).maybeSingle()
      .then(({ data }) => {
        if (data) {
          setExistingPayout(data);
          setMethod(data.method as PayoutMethod);
          if (data.method === 'instapay') { setInstapayNumber(data.instapay_number ?? ''); setInstapayName(data.instapay_receiver_name ?? ''); }
          if (data.method === 'ewallet') { setEwalletNumber(data.ewallet_number ?? ''); setEwalletName(data.ewallet_receiver_name ?? ''); }
          if (data.method === 'bank') { setBankName(data.bank_name ?? ''); setBankSearch(data.bank_name ?? ''); setBankAccount(data.bank_account_number ?? ''); setBankReceiver(data.bank_receiver_name ?? ''); }
        }
        setLoadingExisting(false);
      });
  }, [user]);

  const canSubmit = (): boolean => {
    if (!method) return false;
    if (method === 'instapay') return !!(instapayNumber && instapayName);
    if (method === 'ewallet') return !!(ewalletNumber && ewalletName);
    if (method === 'bank') return !!(bankName && bankAccount && bankReceiver);
    return false;
  };

  const handleSubmit = async () => {
    if (!user || !method) return;
    setSaving(true);
    try {
      const { error } = await supabase.from('driver_payout_methods').upsert({
        driver_user_id: user.id,
        method,
        instapay_number: method === 'instapay' ? instapayNumber : null,
        instapay_receiver_name: method === 'instapay' ? instapayName : null,
        ewallet_number: method === 'ewallet' ? ewalletNumber : null,
        ewallet_receiver_name: method === 'ewallet' ? ewalletName : null,
        bank_name: method === 'bank' ? bankName : null,
        bank_account_number: method === 'bank' ? bankAccount : null,
        bank_receiver_name: method === 'bank' ? bankReceiver : null,
      }, { onConflict: 'driver_user_id' });
      if (error) throw error;
      toast.success(t.common.success);
      navigate('/driver', { replace: true });
    } catch (err: any) {
      toast.error(err.message || t.common.error);
    } finally {
      setSaving(false);
    }
  };

  const methods: { key: PayoutMethod; icon: React.ElementType; label: string }[] = [
    { key: 'instapay', icon: Wallet, label: 'InstaPay' },
    { key: 'ewallet', icon: CreditCard, label: lang === 'ar' ? 'محفظة إلكترونية' : 'E-Wallet' },
    { key: 'bank', icon: Building2, label: t.driverOnboarding?.bankAccount || 'Bank Account' },
  ];

  if (loadingExisting) {
    return (
      <div className="min-h-[100dvh] flex items-center justify-center bg-background">
        <Loader2 className="w-8 h-8 animate-spin text-primary" />
      </div>
    );
  }

  // Show existing payout info with an option to edit
  if (existingPayout && !editing) {
    const methodLabel = existingPayout.method === 'instapay' ? 'InstaPay' : existingPayout.method === 'ewallet' ? (lang === 'ar' ? 'محفظة إلكترونية' : 'E-Wallet') : (t.driverOnboarding?.bankAccount || 'Bank Account');
    const detail = existingPayout.method === 'instapay' ? existingPayout.instapay_number : existingPayout.method === 'ewallet' ? existingPayout.ewallet_number : existingPayout.bank_name;
    const name = existingPayout.method === 'instapay' ? existingPayout.instapay_receiver_name : existingPayout.method === 'ewallet' ? existingPayout.ewallet_receiver_name : existingPayout.bank_receiver_name;
    const Icon = existingPayout.method === 'instapay' ? Wallet : existingPayout.method === 'ewallet' ? CreditCard : Building2;
    return (
      <div className={cn('min-h-[100dvh] bg-background safe-top flex flex-col pb-8', dir === 'rtl' && 'rtl')} dir={dir}>
        <div className="px-5 pt-6 flex items-center justify-between mb-6">
          <div>
            <h1 className="text-2xl font-bold">{t.driverOnboarding?.payoutTitle || 'Payment Method'}</h1>
            <p className="text-sm text-muted-foreground mt-1">{lang === 'ar' ? 'طريقة استلام مدفوعاتك الحالية' : 'Your current payout method'}</p>
          </div>
          <button onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')} className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors px-3 py-2 rounded-xl border border-border shrink-0">
            <Globe className="w-3.5 h-3.5" />
            <span>{lang === 'ar' ? 'English' : 'العربية'}</span>
          </button>
        </div>
        <div className="px-5 space-y-4">
          <div className="flex items-center gap-4 p-5 rounded-2xl border-2 border-primary bg-primary/5">
            <Icon className="w-8 h-8 text-primary shrink-0" />
            <div className="flex-1">
              <p className="font-bold text-base">{methodLabel}</p>
              {detail && <p className="text-sm text-muted-foreground font-mono mt-0.5">{detail}</p>}
              {name && <p className="text-sm text-muted-foreground mt-0.5">{name}</p>}
              {existingPayout.method === 'bank' && existingPayout.bank_account_number && (
                <p className="text-sm text-muted-foreground font-mono mt-0.5">{existingPayout.bank_account_number}</p>
              )}
            </div>
          </div>
          <Button variant="outline" onClick={() => setEditing(true)} className="w-full h-12 rounded-xl font-semibold">
            {lang === 'ar' ? 'تعديل طريقة الدفع' : 'Change payment method'}
          </Button>
          <Button variant="ghost" onClick={() => navigate(-1)} className="w-full h-12 rounded-xl">
            {lang === 'ar' ? 'رجوع' : 'Go back'}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className={cn('min-h-[100dvh] bg-background safe-top flex flex-col pb-8', dir === 'rtl' && 'rtl')} dir={dir}>
      <div className="px-5 pt-6 flex items-center justify-between mb-2">
        <div>
          <h1 className="text-2xl font-bold">{existingPayout ? (lang === 'ar' ? 'تعديل طريقة الدفع' : 'Change Payment Method') : (t.driverOnboarding?.payoutTitle || 'Payment Method')}</h1>
          <p className="text-sm text-muted-foreground mt-1">{t.driverOnboarding?.payoutDesc || 'How would you like to receive your payments?'}</p>
        </div>
        <button
          onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')}
          className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors px-3 py-2 rounded-xl border border-border shrink-0"
        >
          <Globe className="w-3.5 h-3.5" />
          <span>{lang === 'ar' ? 'English' : 'العربية'}</span>
        </button>
      </div>

      <div className="px-5 flex-1 flex flex-col">
        <div className="space-y-3 mb-6">
          {methods.map(({ key, icon: Icon, label }) => (
            <button
              key={key}
              onClick={() => setMethod(key)}
              className={cn(
                'w-full flex items-center gap-3 p-4 rounded-xl border-2 transition-all text-left',
                method === key ? 'border-foreground bg-foreground/5' : 'border-border hover:border-muted-foreground'
              )}
            >
              <Icon className="w-6 h-6 flex-shrink-0" />
              <span className="font-medium">{label}</span>
            </button>
          ))}
        </div>

        {method === 'instapay' && (
          <div className="space-y-3">
            <Input
              placeholder={t.driverOnboarding?.instapayNumber || 'InstaPay number'}
              value={instapayNumber}
              onChange={e => setInstapayNumber(e.target.value)}
              className="h-12"
              type="tel"
              inputMode="numeric"
            />
            <Input
              placeholder={t.driverOnboarding?.instapayName || 'Account holder name'}
              value={instapayName}
              onChange={e => setInstapayName(e.target.value)}
              className="h-12"
            />
          </div>
        )}

        {method === 'ewallet' && (
          <div className="space-y-3">
            <Input
              placeholder={t.driverOnboarding?.ewalletNumber || 'E-Wallet number'}
              value={ewalletNumber}
              onChange={e => setEwalletNumber(e.target.value)}
              className="h-12"
              type="tel"
              inputMode="numeric"
            />
            <Input
              placeholder={t.driverOnboarding?.ewalletName || 'Account holder name'}
              value={ewalletName}
              onChange={e => setEwalletName(e.target.value)}
              className="h-12"
            />
          </div>
        )}

        {method === 'bank' && (
          <div className="space-y-3">
            <div className="relative">
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                <Input
                  placeholder={t.driverOnboarding?.searchBank || 'Search bank name...'}
                  value={bankSearch}
                  onChange={e => { setBankSearch(e.target.value); setShowBankDropdown(true); }}
                  onFocus={() => setShowBankDropdown(true)}
                  className="h-12 pl-10"
                />
              </div>
              {showBankDropdown && (
                <div className="absolute z-50 w-full mt-1 bg-card border border-border rounded-xl shadow-lg max-h-48 overflow-y-auto">
                  {filteredBanks.map(bank => (
                    <button
                      key={bank}
                      onClick={() => { setBankName(bank); setBankSearch(bank); setShowBankDropdown(false); }}
                      className={cn(
                        'w-full text-left px-4 py-2.5 text-sm hover:bg-accent/10 transition-colors',
                        bankName === bank && 'bg-accent/10 font-medium'
                      )}
                    >
                      {bank}
                    </button>
                  ))}
                  {filteredBanks.length === 0 && (
                    <p className="px-4 py-3 text-sm text-muted-foreground">{lang === 'ar' ? 'لا توجد نتائج' : 'No results'}</p>
                  )}
                </div>
              )}
            </div>
            {bankName && <p className="text-xs text-accent font-medium">{bankName}</p>}
            <Input
              placeholder={t.driverOnboarding?.accountNumber || 'Account number'}
              value={bankAccount}
              onChange={e => setBankAccount(e.target.value)}
              className="h-12"
            />
            <Input
              placeholder={t.driverOnboarding?.receiverName || 'Receiver name'}
              value={bankReceiver}
              onChange={e => setBankReceiver(e.target.value)}
              className="h-12"
            />
          </div>
        )}

        <div className="mt-auto pt-6">
          <Button
            onClick={handleSubmit}
            disabled={!canSubmit() || saving}
            className="w-full h-14 text-base font-bold rounded-xl gap-2"
          >
            {saving ? <Loader2 className="w-5 h-5 animate-spin" /> : null}
            {saving ? t.common.loading : (t.driverOnboarding?.savePayout || 'Save Payment Method')}
          </Button>
        </div>
      </div>
    </div>
  );
}
