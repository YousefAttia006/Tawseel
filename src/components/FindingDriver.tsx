import { Bike } from 'lucide-react';
import { useLanguage } from '@/i18n/LanguageContext';

/**
 * Radar-pulse "finding your driver" animation.
 * Brand-green concentric ripples expanding behind a floating bike icon.
 */
export function FindingDriver() {
  const { lang } = useLanguage();

  return (
    <div className="flex flex-col items-center justify-center py-10 gap-6">
      <div className="relative w-36 h-36 flex items-center justify-center">
        {/* Expanding radar rings */}
        <span className="absolute inset-0 rounded-full bg-primary/20 radar-ring" />
        <span className="absolute inset-0 rounded-full bg-primary/20 radar-ring radar-ring-delay-1" />
        <span className="absolute inset-0 rounded-full bg-primary/20 radar-ring radar-ring-delay-2" />
        {/* Center disc with bike */}
        <div className="relative w-20 h-20 rounded-full bg-primary shadow-lg shadow-primary/30 flex items-center justify-center float-y">
          <Bike className="w-9 h-9 text-primary-foreground" />
        </div>
      </div>
      <div className="text-center space-y-1">
        <p className="text-base font-bold">
          {lang === 'ar' ? 'جارٍ البحث عن سائق...' : 'Finding your driver…'}
        </p>
        <p className="text-sm text-muted-foreground">
          {lang === 'ar' ? 'سنخطرك فور قبول سائق للطلب' : "We'll notify you as soon as a driver accepts"}
        </p>
      </div>
    </div>
  );
}
