import { useState, useEffect, useRef, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { useSwipeBack } from '@/hooks/useSwipeBack';
import { useLanguage } from '@/i18n/LanguageContext';
import { useAuth } from '@/hooks/useAuth';
import { supabase } from '@/integrations/supabase/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import {
  ArrowLeft, ArrowRight, Upload, Camera, Check,
  Loader2, BookmarkCheck, Globe,
} from 'lucide-react';
import { toast } from 'sonner';
import { motion, AnimatePresence } from 'framer-motion';
import { cn } from '@/lib/utils';

const TOTAL_STEPS = 6;
const DRAFT_KEY = 'tawseel_driver_draft';       // explicit "Save as Draft"
const CAMERA_KEY = 'tawseel_driver_camera_tmp';  // auto-saved on each file upload (camera recovery)

// Files stored as Supabase public URLs so they survive iOS process kill
interface FormData {
  full_name: string;
  phone: string;
  second_phone: string;
  date_of_birth: string;
  national_id_number: string;
  governorate: string;
  national_id_expiry: string;
  driving_license_expiry: string;
  vehicle_license_expiry: string;
  plate_number: string;
  national_id_front: string | null;
  national_id_back: string | null;
  driving_license_front: string | null;
  driving_license_back: string | null;
  vehicle_license_front: string | null;
  vehicle_license_back: string | null;
  criminal_record: string | null;
  selfie: string | null;
}

const initialForm: FormData = {
  full_name: '', phone: '', second_phone: '', date_of_birth: '',
  national_id_number: '', governorate: '', national_id_expiry: '',
  driving_license_expiry: '', vehicle_license_expiry: '', plate_number: '',
  national_id_front: null, national_id_back: null,
  driving_license_front: null, driving_license_back: null,
  vehicle_license_front: null, vehicle_license_back: null,
  criminal_record: null, selfie: null,
};

function loadDraft(): { form: FormData; step: number } | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

function loadCameraRecovery(): { form: FormData; step: number; savedAt: number } | null {
  try {
    const raw = localStorage.getItem(CAMERA_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    // Only recover if less than 24 hours old
    if (Date.now() - parsed.savedAt > 24 * 60 * 60 * 1000) {
      localStorage.removeItem(CAMERA_KEY);
      return null;
    }
    return parsed;
  } catch { return null; }
}

function saveCameraRecovery(form: FormData, step: number) {
  try {
    localStorage.setItem(CAMERA_KEY, JSON.stringify({ form, step, savedAt: Date.now() }));
  } catch {}
}

function clearAll() {
  try {
    localStorage.removeItem(DRAFT_KEY);
    localStorage.removeItem(CAMERA_KEY);
  } catch {}
}

// Compress an image file to max 1200px wide at JPEG 0.78 quality before upload.
// Reduces typical phone photos from 4-8 MB down to ~200-400 KB.
// PDFs and non-images are returned unchanged.
async function compressImage(file: File): Promise<File> {
  if (!file.type.startsWith('image/')) return file;
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        try {
          const MAX = 1200;
          let w = img.width, h = img.height;
          if (w > MAX) { h = Math.round((h * MAX) / w); w = MAX; }
          const canvas = document.createElement('canvas');
          canvas.width = w; canvas.height = h;
          canvas.getContext('2d')!.drawImage(img, 0, 0, w, h);
          // Use toDataURL (synchronous) — toBlob can silently hang in iOS WKWebView
          const dataUrl = canvas.toDataURL('image/jpeg', 0.78);
          const base64 = dataUrl.split(',')[1];
          if (!base64) { resolve(file); return; }
          const binary = atob(base64);
          const bytes = new Uint8Array(binary.length);
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
          const blob = new Blob([bytes], { type: 'image/jpeg' });
          resolve(new File([blob], file.name.replace(/\.[^.]+$/, '.jpg'), { type: 'image/jpeg' }));
        } catch {
          resolve(file);
        }
      };
      img.onerror = () => resolve(file);
      img.src = e.target?.result as string;
    };
    reader.onerror = () => resolve(file);
    reader.readAsDataURL(file);
  });
}

export default function DriverOnboarding() {
  const { t, lang, setLang, dir } = useLanguage();
  const { user, signOut } = useAuth();
  const navigate = useNavigate();

  // --- Draft / camera recovery detection (runs once on mount) ---
  const draft = loadDraft();
  const cameraRecovery = !draft ? loadCameraRecovery() : null;

  // Initialise from draft first, then camera recovery, then blank
  const [step, setStep] = useState(draft?.step ?? cameraRecovery?.step ?? 1);
  const [form, setForm] = useState<FormData>(draft?.form ?? cameraRecovery?.form ?? initialForm);
  // Only show "continue?" modal for explicit saved drafts.
  // Camera recovery silently restores — no interruption needed.
  const [showDraftModal, setShowDraftModal] = useState(!!draft);
  const [showLeaveModal, setShowLeaveModal] = useState(false);
  const [uploading, setUploading] = useState<Record<string, boolean>>({});
  // Local object URLs for immediate image preview — avoids any WKWebView external-URL issues.
  // These are session-only (in-memory); after app restart, form URLs (Supabase public) are used instead.
  const [localPreviews, setLocalPreviews] = useState<Record<string, string>>({});
  const localPreviewsRef = useRef<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const submittedRef = useRef(false);

  useSwipeBack(() => {
    if (step > 1) setStep(s => s - 1);
    else setShowLeaveModal(true);
  });

  const userIdRef = useRef<string | undefined>(user?.id);
  useEffect(() => {
    if (user?.id) userIdRef.current = user.id;
  }, [user?.id]);

  const handleLeaveAndSignOut = useCallback(async () => {
    clearAll();
    await signOut();
    navigate('/auth', { replace: true });
  }, [signOut, navigate]);

  // Auto-save to CAMERA_KEY on every form/step change (debounced 300ms).
  // This guarantees state is in localStorage before any camera interaction,
  // even if the touchstart event is swallowed by WKWebView before JS fires.
  useEffect(() => {
    const timer = setTimeout(() => {
      const hasData = Object.values(form).some(v => v);
      if (hasData) saveCameraRecovery(form, step);
    }, 300);
    return () => clearTimeout(timer);
  }, [form, step]);

  // Keep localPreviewsRef in sync so the unmount cleanup can revoke all objectURLs
  useEffect(() => { localPreviewsRef.current = localPreviews; }, [localPreviews]);

  // Clear camera recovery key on intentional unmount; revoke all objectURLs to free memory
  useEffect(() => {
    return () => {
      if (!submittedRef.current) {
        localStorage.removeItem(CAMERA_KEY);
      }
      Object.values(localPreviewsRef.current).forEach(u => URL.revokeObjectURL(u));
    };
  }, []);

  const set = (key: keyof FormData, val: string | null) =>
    setForm(prev => ({ ...prev, [key]: val }));

  const uploadFile = async (file: File, path: string): Promise<string | null> => {
    const { error } = await supabase.storage.from('driver-documents').upload(path, file, { upsert: true });
    if (error) { console.error('Upload error:', error); return null; }
    const { data } = supabase.storage.from('driver-documents').getPublicUrl(path);
    return data.publicUrl;
  };

  const handleFile = async (key: keyof FormData, file: File | null) => {
    if (!file) return;
    let uid = userIdRef.current ?? user?.id;
    if (!uid) {
      const { data: { session } } = await supabase.auth.getSession();
      uid = session?.user?.id;
    }
    if (!uid) { toast.error(lang === 'ar' ? 'انتهت الجلسة. يرجى تسجيل الدخول مجدداً.' : 'Session expired. Please log in again.'); return; }

    setUploading(prev => ({ ...prev, [key]: true }));
    try {
      const compressed = await compressImage(file);

      // Show the image IMMEDIATELY from a local objectURL — no network needed,
      // guaranteed to work in WKWebView regardless of bucket/CORS settings.
      const localUrl = URL.createObjectURL(compressed);
      setLocalPreviews(prev => {
        if (prev[key as string]) URL.revokeObjectURL(prev[key as string]);
        return { ...prev, [key as string]: localUrl };
      });

      const ext = compressed.name.split('.').pop() || 'jpg';
      const path = `${uid}/${key}_${Date.now()}.${ext}`;
      const url = await uploadFile(compressed, path);
      if (url) {
        const newForm = { ...form, [key]: url };
        setForm(newForm);
        saveCameraRecovery(newForm, step);
      } else {
        // Upload failed — clear local preview so the upload buttons reappear
        setLocalPreviews(prev => {
          const next = { ...prev };
          URL.revokeObjectURL(next[key as string]);
          delete next[key as string];
          return next;
        });
        toast.error(lang === 'ar' ? 'فشل الرفع. يرجى المحاولة مرة أخرى.' : 'Upload failed. Please try again.');
      }
    } finally {
      setUploading(prev => ({ ...prev, [key]: false }));
    }
  };

  const handleSaveDraft = () => {
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify({ form, step }));
      localStorage.removeItem(CAMERA_KEY);
      toast.success(t.driverOnboarding?.draftSaved || 'Draft saved!');
    } catch {
      toast.error(t.common.error);
    }
  };


  const handleResumeDraft = () => {
    // form and step are already initialised from the draft/recovery on mount
    setShowDraftModal(false);
  };

  const handleDiscardDraft = () => {
    clearAll();
    setForm(initialForm);
    setStep(1);
    setShowDraftModal(false);
  };

  const canProceed = (): boolean => {
    switch (step) {
      case 1: return !!(form.full_name && form.phone && form.second_phone && form.date_of_birth && form.national_id_number && form.governorate && form.national_id_expiry);
      case 2: return !!(form.national_id_front && form.national_id_back);
      case 3: return !!(form.driving_license_expiry && form.driving_license_front && form.driving_license_back);
      case 4: return !!(form.vehicle_license_front && form.vehicle_license_back && form.vehicle_license_expiry && form.plate_number);
      case 5: return !!form.criminal_record;
      case 6: return !!form.selfie;
      default: return false;
    }
  };

  const handleSubmit = async () => {
    setSubmitting(true);
    try {
      let uid = user?.id;
      if (!uid) {
        const { data: { session } } = await supabase.auth.getSession();
        uid = session?.user?.id;
      }
      if (!uid) {
        toast.error(lang === 'ar' ? 'انتهت الجلسة. يرجى تسجيل الدخول مجدداً.' : 'Session expired. Please log in again.');
        navigate('/auth', { replace: true });
        return;
      }

      const { error } = await supabase.from('driver_profiles').update({
        full_name: form.full_name,
        phone: form.phone,
        second_phone: form.second_phone,
        date_of_birth: form.date_of_birth,
        national_id_number: form.national_id_number,
        governorate: form.governorate,
        national_id_expiry: form.national_id_expiry,
        national_id_url: form.national_id_front,
        national_id_back_url: form.national_id_back,
        driving_license_expiry: form.driving_license_expiry,
        driving_license_front_url: form.driving_license_front,
        driving_license_back_url: form.driving_license_back,
        vehicle_license_front_url: form.vehicle_license_front,
        vehicle_license_back_url: form.vehicle_license_back,
        vehicle_license_expiry: form.vehicle_license_expiry,
        plate_number: form.plate_number,
        criminal_record_url: form.criminal_record,
        selfie_url: form.selfie,
        onboarding_completed: true,
        approval_status: 'pending',
      }).eq('user_id', uid);

      if (error) throw error;
      submittedRef.current = true;
      clearAll();
      toast.success(t.driverOnboarding?.submitted || 'Application submitted!');
      navigate('/driver/status', { replace: true });
    } catch (err: any) {
      toast.error(err.message || t.common.error);
    } finally {
      setSubmitting(false);
    }
  };

  // ---- Sub-components ----

  // For selfie step — camera-only input + gallery fallback
  const SelfieBox = () => {
    const isUploading = uploading['selfie'];
    const url = form.selfie;
    // localPreviews first (current session, instant); Supabase URL as fallback (after app restart)
    const displayUrl = localPreviews['selfie'] ?? url;
    return (
      <div className="space-y-2">
        <label className="text-sm font-medium text-foreground">
          {t.driverOnboarding?.selfieCapture || 'Live Selfie'}
        </label>
        {displayUrl && !isUploading ? (
          <div className="relative w-full h-48 border-2 border-accent rounded-xl overflow-hidden bg-accent/5">
            <img src={displayUrl} alt="" className="h-full w-full object-cover" />
            <div className="absolute bottom-2 right-2">
              <label
                className="text-xs bg-background/90 rounded-lg px-3 py-1.5 cursor-pointer border border-border shadow-sm"
              >
                {lang === 'ar' ? 'تغيير' : 'Change'}
                <input type="file" accept="image/*" capture="user" className="hidden"
                  onChange={(e) => handleFile('selfie', e.target.files?.[0] || null)} />
              </label>
            </div>
          </div>
        ) : isUploading ? (
          <div className="flex flex-col items-center justify-center w-full h-48 border-2 border-dashed rounded-xl gap-2 text-muted-foreground">
            <Loader2 className="w-8 h-8 animate-spin text-primary" />
            <span className="text-xs">{lang === 'ar' ? 'جاري الرفع…' : 'Uploading…'}</span>
          </div>
        ) : (
          <div className="space-y-3">
            {/* Primary: open front camera directly */}
            <label
              className="flex flex-col items-center justify-center w-full h-40 border-2 border-dashed border-primary/50 rounded-xl cursor-pointer hover:bg-primary/5 transition-colors gap-3 text-muted-foreground"
            >
              <Camera className="w-10 h-10 text-primary" />
              <span className="text-sm font-medium text-primary">
                {t.driverOnboarding?.takeSelfie || 'Take Selfie'}
              </span>
              <input type="file" accept="image/*" capture="user" className="hidden"
                onChange={(e) => handleFile('selfie', e.target.files?.[0] || null)} />
            </label>
            {/* Fallback: gallery */}
            <label
              className="flex items-center justify-center gap-2 text-xs text-muted-foreground cursor-pointer py-2 hover:text-foreground transition-colors"
            >
              <Upload className="w-3 h-3" />
              <span>{lang === 'ar' ? 'أو ارفع من المعرض' : 'Or upload from gallery'}</span>
              <input type="file" accept="image/*" className="hidden"
                onChange={(e) => handleFile('selfie', e.target.files?.[0] || null)} />
            </label>
          </div>
        )}
        {displayUrl && !isUploading && (
          <div className="flex items-center gap-1 text-xs text-accent">
            <Check className="w-3 h-3" />
            <span>{t.driverOnboarding?.uploaded || 'Uploaded'}</span>
          </div>
        )}
      </div>
    );
  };

  // For document steps — separate "Take Photo" and "Upload File" buttons
  const DocumentBox = ({
    label,
    fileKey,
    accept = 'image/*',
  }: {
    label: string;
    fileKey: keyof FormData;
    accept?: string;
  }) => {
    const isUploading = uploading[fileKey];
    const url = form[fileKey] as string | null;
    const displayUrl = localPreviews[fileKey as string] ?? url;

    if (isUploading) return (
      <div className="space-y-2">
        <label className="text-sm font-medium text-foreground">{label}</label>
        <div className="flex flex-col items-center justify-center w-full h-36 border-2 border-dashed rounded-xl gap-2 text-muted-foreground">
          <Loader2 className="w-8 h-8 animate-spin text-primary" />
          <span className="text-xs">{lang === 'ar' ? 'جاري الرفع…' : 'Uploading…'}</span>
        </div>
      </div>
    );

    if (displayUrl) return (
      <div className="space-y-2">
        <label className="text-sm font-medium text-foreground">{label}</label>
        <div className="relative w-full h-36 border-2 border-accent rounded-xl overflow-hidden bg-accent/5">
          <img src={displayUrl} alt="" className="h-full w-full object-contain p-1" />
          <div className="absolute bottom-2 right-2">
            <label
              className="text-xs bg-background/90 rounded-lg px-3 py-1.5 cursor-pointer border border-border shadow-sm"
            >
              {lang === 'ar' ? 'تغيير' : 'Change'}
              <input type="file" accept={accept} className="hidden"
                onChange={(e) => handleFile(fileKey, e.target.files?.[0] || null)} />
            </label>
          </div>
        </div>
        <div className="flex items-center gap-1 text-xs text-accent">
          <Check className="w-3 h-3" />
          <span>{t.driverOnboarding?.uploaded || 'Uploaded'}</span>
        </div>
      </div>
    );

    return (
      <div className="space-y-2">
        <label className="text-sm font-medium text-foreground">{label}</label>
        <div className="grid grid-cols-2 gap-3">
          <label
            className="flex flex-col items-center justify-center h-28 border-2 border-dashed rounded-xl cursor-pointer hover:border-primary hover:bg-primary/5 transition-colors gap-2 text-muted-foreground"
          >
            <Camera className="w-7 h-7" />
            <span className="text-xs">{lang === 'ar' ? 'التقط صورة' : 'Take Photo'}</span>
            <input type="file" accept="image/*" capture="environment" className="hidden"
              onChange={(e) => handleFile(fileKey, e.target.files?.[0] || null)} />
          </label>
          <label
            className="flex flex-col items-center justify-center h-28 border-2 border-dashed rounded-xl cursor-pointer hover:border-primary hover:bg-primary/5 transition-colors gap-2 text-muted-foreground"
          >
            <Upload className="w-7 h-7" />
            <span className="text-xs">{lang === 'ar' ? 'ارفع ملف' : 'Upload File'}</span>
            <input type="file" accept={accept} className="hidden"
              onChange={(e) => handleFile(fileKey, e.target.files?.[0] || null)} />
          </label>
        </div>
      </div>
    );
  };

  const stepTitles = [
    t.driverOnboarding?.step1Title || 'Personal Information',
    t.driverOnboarding?.step2Title || 'National ID',
    t.driverOnboarding?.step3Title || 'Driving License',
    t.driverOnboarding?.step4Title || 'Vehicle License',
    t.driverOnboarding?.step5Title || 'Criminal Record',
    t.driverOnboarding?.step6Title || 'Live Selfie',
  ];

  return (
    <div className={cn('min-h-[100dvh] bg-background safe-top flex flex-col', dir === 'rtl' && 'rtl')} dir={dir}>
      {/* Draft resume modal */}
      <AnimatePresence>
        {showDraftModal && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 bg-black/60 flex items-end justify-center p-4"
          >
            <motion.div
              initial={{ y: 60, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 60, opacity: 0 }}
              className="bg-background rounded-2xl p-6 w-full max-w-md space-y-4 shadow-xl"
            >
              <div className="flex items-center gap-3">
                <BookmarkCheck className="w-8 h-8 text-primary flex-shrink-0" />
                <div>
                  <h2 className="text-lg font-bold">{t.driverOnboarding?.continueDraftQ || 'Continue your application?'}</h2>
                  <p className="text-sm text-muted-foreground mt-1">
                    {t.driverOnboarding?.continueDraftDesc || 'You have a saved draft. Would you like to continue from where you left off?'}
                  </p>
                </div>
              </div>
              <div className="flex gap-3">
                <Button onClick={handleResumeDraft} className="flex-1 h-12">
                  {t.driverOnboarding?.yesResume || 'Yes, continue'}
                </Button>
                <Button variant="outline" onClick={() => void handleLeaveAndSignOut()} className="flex-1 h-12">
                  {t.driverOnboarding?.startFresh || 'Start over'}
                </Button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Leave / exit confirmation modal */}
      <AnimatePresence>
        {showLeaveModal && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-50 bg-black/60 flex items-end justify-center p-4"
          >
            <motion.div
              initial={{ y: 60, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: 60, opacity: 0 }}
              className="bg-background rounded-2xl p-6 w-full max-w-md space-y-4 shadow-xl"
            >
              <div>
                <h2 className="text-lg font-bold">{t.driverOnboarding?.leaveTitle || 'Leave Registration?'}</h2>
                <p className="text-sm text-muted-foreground mt-1">{t.driverOnboarding?.leaveDesc || 'Your progress will be lost. Save a draft first if you want to come back later.'}</p>
              </div>
              <div className="flex gap-3">
                <Button variant="outline" onClick={() => setShowLeaveModal(false)} className="flex-1 h-12">
                  {t.driverOnboarding?.stayHere || 'Keep Going'}
                </Button>
                <Button variant="destructive" onClick={() => void handleLeaveAndSignOut()} className="flex-1 h-12">
                  {t.driverOnboarding?.leaveConfirm || 'Leave & Sign Out'}
                </Button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Header */}
      <div className="px-5 pt-6 pb-3 flex items-center gap-3">
        <button
          onClick={() => {
            if (step > 1) setStep(s => s - 1);
            else setShowLeaveModal(true);
          }}
          aria-label={t.common.back}
          className="icon-btn"
        >
          <ArrowLeft className="w-5 h-5" />
        </button>
        <div className="flex-1">
          <p className="text-xs text-muted-foreground">{t.driverOnboarding?.stepOf || 'Step'} {step} {t.common.of} {TOTAL_STEPS}</p>
          <h1 className="text-lg font-bold">{stepTitles[step - 1]}</h1>
        </div>
        {/* Language toggle */}
        <button
          onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')}
          className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors px-3 py-2 rounded-xl border border-border"
        >
          <Globe className="w-3.5 h-3.5" />
          <span>{lang === 'ar' ? 'English' : 'العربية'}</span>
        </button>
      </div>

      <div className="px-5 mb-4">
        <Progress value={(step / TOTAL_STEPS) * 100} className="h-2" />
      </div>

      <div className="flex-1 min-h-0 px-5 pb-36 overflow-y-auto">
        <AnimatePresence mode="wait">
          <motion.div
            key={step}
            initial={{ opacity: 0, x: dir === 'rtl' ? -20 : 20 }}
            animate={{ opacity: 1, x: 0 }}
            exit={{ opacity: 0, x: dir === 'rtl' ? 20 : -20 }}
            className="space-y-4"
          >
            {step === 1 && (
              <>
                <Input
                  placeholder={t.driverOnboarding?.fullNameId || 'Full name (as on National ID)'}
                  value={form.full_name}
                  onChange={e => set('full_name', e.target.value)}
                  className="h-12"
                />
                <Input
                  placeholder={t.driverOnboarding?.primaryPhone || 'Primary phone number'}
                  value={form.phone}
                  onChange={e => set('phone', e.target.value)}
                  type="tel"
                  className="h-12"
                />
                <Input
                  placeholder={t.driverOnboarding?.secondPhone || 'Second phone number'}
                  value={form.second_phone}
                  onChange={e => set('second_phone', e.target.value)}
                  type="tel"
                  className="h-12"
                />
                <div className="space-y-1">
                  <label className="text-sm font-medium text-foreground">{t.driverOnboarding?.dateOfBirth || 'Date of birth'}</label>
                  <Input type="date" value={form.date_of_birth} onChange={e => set('date_of_birth', e.target.value)} className="h-12" />
                </div>
                <Input
                  placeholder={t.driverOnboarding?.nationalIdNumber || 'National ID number'}
                  value={form.national_id_number}
                  onChange={e => set('national_id_number', e.target.value)}
                  className="h-12"
                />
                <select
                  value={form.governorate}
                  onChange={e => set('governorate', e.target.value)}
                  className="h-12 w-full rounded-md border border-input bg-background px-3 py-2 text-sm ring-offset-background focus:outline-none focus:ring-2 focus:ring-ring focus:ring-offset-2"
                >
                  <option value="">{t.driverOnboarding?.selectGovernorate || 'Select governorate'}</option>
                  {[
                    lang === 'ar' ? 'القاهرة' : 'Cairo',
                    lang === 'ar' ? 'الإسكندرية' : 'Alexandria',
                    lang === 'ar' ? 'الجيزة' : 'Giza',
                    lang === 'ar' ? 'القليوبية' : 'Qalyubia',
                    lang === 'ar' ? 'الدقهلية' : 'Dakahlia',
                    lang === 'ar' ? 'الشرقية' : 'Sharqia',
                    lang === 'ar' ? 'الغربية' : 'Gharbia',
                    lang === 'ar' ? 'المنوفية' : 'Menoufia',
                    lang === 'ar' ? 'البحيرة' : 'Beheira',
                    lang === 'ar' ? 'كفر الشيخ' : 'Kafr El Sheikh',
                    lang === 'ar' ? 'دمياط' : 'Damietta',
                    lang === 'ar' ? 'بورسعيد' : 'Port Said',
                    lang === 'ar' ? 'الإسماعيلية' : 'Ismailia',
                    lang === 'ar' ? 'السويس' : 'Suez',
                    lang === 'ar' ? 'جنوب سيناء' : 'South Sinai',
                    lang === 'ar' ? 'شمال سيناء' : 'North Sinai',
                    lang === 'ar' ? 'البحر الأحمر' : 'Red Sea',
                    lang === 'ar' ? 'مطروح' : 'Matrouh',
                    lang === 'ar' ? 'الأقصر' : 'Luxor',
                    lang === 'ar' ? 'أسوان' : 'Aswan',
                    lang === 'ar' ? 'قنا' : 'Qena',
                    lang === 'ar' ? 'سوهاج' : 'Sohag',
                    lang === 'ar' ? 'أسيوط' : 'Asyut',
                    lang === 'ar' ? 'المنيا' : 'Minya',
                    lang === 'ar' ? 'بني سويف' : 'Beni Suef',
                    lang === 'ar' ? 'الفيوم' : 'Faiyum',
                    lang === 'ar' ? 'الوادي الجديد' : 'New Valley',
                  ].map(gov => (
                    <option key={gov} value={gov}>{gov}</option>
                  ))}
                </select>
                <div className="space-y-1">
                  <label className="text-sm font-medium text-foreground">{t.driverOnboarding?.nationalIdExpiry || 'National ID expiry date'}</label>
                  <Input type="date" value={form.national_id_expiry} onChange={e => set('national_id_expiry', e.target.value)} className="h-12" />
                </div>
              </>
            )}

            {step === 2 && (
              <>
                <DocumentBox label={t.driverOnboarding?.idFront || 'National ID (Front)'} fileKey="national_id_front" />
                <DocumentBox label={t.driverOnboarding?.idBack || 'National ID (Back)'} fileKey="national_id_back" />
              </>
            )}

            {step === 3 && (
              <>
                <div className="space-y-1">
                  <label className="text-sm font-medium text-foreground">{t.driverOnboarding?.licenseExpiry || 'Driving license expiry date'}</label>
                  <Input type="date" value={form.driving_license_expiry} onChange={e => set('driving_license_expiry', e.target.value)} className="h-12" />
                </div>
                <DocumentBox label={t.driverOnboarding?.licenseFront || 'Driving License (Front)'} fileKey="driving_license_front" />
                <DocumentBox label={t.driverOnboarding?.licenseBack || 'Driving License (Back)'} fileKey="driving_license_back" />
              </>
            )}

            {step === 4 && (
              <>
                <DocumentBox label={t.driverOnboarding?.vehicleLicenseFront || 'Vehicle License (Front)'} fileKey="vehicle_license_front" />
                <DocumentBox label={t.driverOnboarding?.vehicleLicenseBack || 'Vehicle License (Back)'} fileKey="vehicle_license_back" />
                <div className="space-y-1">
                  <label className="text-sm font-medium text-foreground">{t.driverOnboarding?.vehicleLicenseExpiry || 'Vehicle license expiry date'}</label>
                  <Input type="date" value={form.vehicle_license_expiry} onChange={e => set('vehicle_license_expiry', e.target.value)} className="h-12" />
                </div>
                <Input
                  placeholder={t.driverOnboarding?.plateNumber || 'Motorcycle plate number'}
                  value={form.plate_number}
                  onChange={e => set('plate_number', e.target.value)}
                  className="h-12"
                />
              </>
            )}

            {step === 5 && (
              <>
                <p className="text-sm text-muted-foreground">{t.driverOnboarding?.criminalRecordDesc || 'Upload a photo or scanned copy of your criminal record document.'}</p>
                <DocumentBox label={t.driverOnboarding?.criminalRecord || 'Criminal Record'} fileKey="criminal_record" accept="image/*,.pdf" />
              </>
            )}

            {step === 6 && (
              <>
                <p className="text-sm text-muted-foreground">{t.driverOnboarding?.selfieDesc || 'Take a live selfie to verify your identity. Position your face clearly in the frame.'}</p>
                <SelfieBox />
              </>
            )}

          </motion.div>
        </AnimatePresence>
      </div>

      {/* Bottom action bar */}
      {step <= TOTAL_STEPS && (
        <div className="fixed bottom-0 left-0 right-0 bg-background border-t border-border safe-bottom">
          <div className="px-5 pt-3 pb-4 space-y-2">
            {!canProceed() && (
              <p className="text-xs text-destructive text-center">
                {t.driverOnboarding?.fillAllFields || 'Please fill all required fields to continue'}
              </p>
            )}
            <div className="flex gap-3">
              {/* Save as Draft */}
              <button
                type="button"
                onClick={handleSaveDraft}
                className="flex items-center gap-1.5 px-4 h-14 rounded-xl border border-border text-sm text-muted-foreground hover:text-foreground hover:border-foreground transition-colors flex-shrink-0"
              >
                <BookmarkCheck className="w-4 h-4" />
                <span className="hidden sm:inline">{t.driverOnboarding?.saveDraft || 'Save Draft'}</span>
              </button>

              {/* Next / Submit */}
              {step < TOTAL_STEPS ? (
                <Button
                  onClick={() => setStep(s => s + 1)}
                  disabled={!canProceed()}
                  className="flex-1 h-14 text-base font-bold rounded-xl gap-2"
                >
                  {t.driverOnboarding?.next || 'Next'}
                  <ArrowRight className="w-5 h-5" />
                </Button>
              ) : (
                <Button
                  onClick={handleSubmit}
                  disabled={!canProceed() || submitting}
                  className="flex-1 h-14 text-base font-bold rounded-xl gap-2"
                >
                  {submitting && <Loader2 className="w-5 h-5 animate-spin" />}
                  {submitting ? t.common.loading : (t.driverOnboarding?.submitApplication || 'Submit Application')}
                </Button>
              )}
            </div>

            {/* Language switcher row at bottom */}
            <div className="flex justify-center pt-1">
              <button
                onClick={() => setLang(lang === 'ar' ? 'en' : 'ar')}
                className="flex items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground transition-colors"
              >
                <Globe className="w-3 h-3" />
                <span>{lang === 'ar' ? 'Switch to English' : 'التبديل إلى العربية'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
