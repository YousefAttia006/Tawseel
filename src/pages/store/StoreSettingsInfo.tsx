import { useSwipeBack } from '@/hooks/useSwipeBack';
import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { ArrowLeft, ArrowRight, MapPin } from 'lucide-react';
import { useLanguage } from '@/i18n/LanguageContext';
import { useAuth } from '@/hooks/useAuth';
import { supabase } from '@/integrations/supabase/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { toast } from 'sonner';
import { AddressPickerSheet } from '@/components/AddressPickerSheet';

export default function StoreSettingsInfo() {
  const { t, dir } = useLanguage();
  const { user } = useAuth();
  const navigate = useNavigate();
  useSwipeBack();
  const [storeName, setStoreName] = useState('');
  const [address, setAddress] = useState('');
  const [lat, setLat] = useState<number | null>(null);
  const [lng, setLng] = useState<number | null>(null);
  const [phone, setPhone] = useState('');
  const [saving, setSaving] = useState(false);
  const [mapOpen, setMapOpen] = useState(false);

  const BackIcon = dir === 'rtl' ? ArrowRight : ArrowLeft;

  useEffect(() => {
    if (!user) return;
    supabase.from('store_profiles').select('*').eq('user_id', user.id).maybeSingle()
      .then(({ data }) => {
        if (data) {
          setStoreName(data.store_name || '');
          setAddress(data.address || '');
          setPhone(data.phone || '');
          setLat(data.lat ?? null);
          setLng(data.lng ?? null);
        }
      });
  }, [user?.id]);

  const handleSave = async () => {
    if (!user) return;
    if (!address.trim()) {
      toast.error(dir === 'rtl' ? 'يرجى كتابة العنوان' : 'Please enter a written address');
      return;
    }
    if (!lat || !lng) {
      toast.error(dir === 'rtl' ? 'يرجى تحديد الموقع على الخريطة' : 'Please pin your location on the map');
      return;
    }
    setSaving(true);
    const { error } = await supabase.from('store_profiles')
      .update({ store_name: storeName, address, lat, lng, phone })
      .eq('user_id', user.id);
    if (error) toast.error(t.common.error);
    else toast.success(t.common.success);
    setSaving(false);
  };

  const canSave = !!address.trim() && !!lat && !!lng;

  return (
    <div className="min-h-[100dvh] bg-background safe-top">
      <div className="px-5 pt-6 pb-4 flex items-center gap-3">
        <button onClick={() => navigate(-1)} className="icon-btn -ms-2">
          <BackIcon className="w-5 h-5" />
        </button>
        <h1 className="text-lg font-bold">{t.settings.storeInfo}</h1>
      </div>

      <div className="px-5 space-y-4">
        <Input placeholder={t.store.storeName} value={storeName} onChange={e => setStoreName(e.target.value)} className="h-12" />

        {/* Written address — mandatory */}
        <div className="space-y-1">
          <Input
            placeholder={dir === 'rtl' ? 'العنوان المكتوب *' : 'Written address *'}
            value={address}
            onChange={e => setAddress(e.target.value)}
            className="h-12"
          />
          {!address.trim() && (
            <p className="text-xs text-destructive px-1">
              {dir === 'rtl' ? 'مطلوب' : 'Required'}
            </p>
          )}
        </div>

        {/* Google Maps location picker — mandatory */}
        <div className="space-y-1">
          <button
            onClick={() => setMapOpen(true)}
            className={`w-full h-12 flex items-center gap-3 px-4 rounded-xl border text-start transition-colors ${
              lat && lng
                ? 'border-primary bg-primary/5 text-foreground'
                : 'border-input bg-background text-muted-foreground'
            }`}
          >
            <MapPin className={`w-4 h-4 shrink-0 ${lat && lng ? 'text-primary' : ''}`} />
            <span className="truncate text-sm">
              {lat && lng
                ? (dir === 'rtl' ? 'تم تحديد الموقع ✓' : 'Location pinned ✓')
                : (dir === 'rtl' ? 'تحديد الموقع على الخريطة *' : 'Pin location on map *')}
            </span>
          </button>
          {!lat || !lng ? (
            <p className="text-xs text-destructive px-1">
              {dir === 'rtl' ? 'مطلوب' : 'Required'}
            </p>
          ) : null}
        </div>

        <Input placeholder={t.auth.phone} value={phone} onChange={e => setPhone(e.target.value)} className="h-12" />

        <Button
          onClick={handleSave}
          disabled={saving || !canSave}
          className="w-full h-12 font-bold rounded-xl"
        >
          {saving ? t.common.loading : t.common.save}
        </Button>
      </div>

      <AddressPickerSheet
        open={mapOpen}
        onClose={() => setMapOpen(false)}
        onSelect={(addr, pickedLat, pickedLng) => {
          setLat(pickedLat);
          setLng(pickedLng);
          if (!address.trim() && addr) setAddress(addr);
          setMapOpen(false);
        }}
        title={dir === 'rtl' ? 'موقع المتجر' : 'Store Location'}
        type="pickup"
      />
    </div>
  );
}
