import { useNavigate } from 'react-router-dom';
import { ArrowLeft, ArrowRight, X } from 'lucide-react';
import { useLanguage } from '@/i18n/LanguageContext';
import { cn } from '@/lib/utils';

interface BackButtonProps {
  /** Custom handler — defaults to navigate(-1) */
  onClick?: () => void;
  /** "back" shows an RTL-aware arrow, "close" shows an X */
  variant?: 'back' | 'close';
  className?: string;
}

/**
 * Soft circular back/close button used in page headers.
 * RTL-aware: the back arrow flips for Arabic.
 */
export function BackButton({ onClick, variant = 'back', className }: BackButtonProps) {
  const navigate = useNavigate();
  const { dir } = useLanguage();

  const Icon = variant === 'close' ? X : dir === 'rtl' ? ArrowRight : ArrowLeft;

  return (
    <button
      type="button"
      onClick={onClick ?? (() => navigate(-1))}
      aria-label={variant === 'close' ? 'Close' : 'Back'}
      className={cn('icon-btn shrink-0', className)}
    >
      <Icon className="w-5 h-5" />
    </button>
  );
}
