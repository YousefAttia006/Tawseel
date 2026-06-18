import { useLocation, useNavigate } from 'react-router-dom';
import { Home, Package, Settings, Wallet, Bell } from 'lucide-react';
import { motion } from 'framer-motion';
import { useLanguage } from '@/i18n/LanguageContext';
import { cn } from '@/lib/utils';

interface NavItem {
  path: string;
  icon: React.ElementType;
  labelKey: 'home' | 'deliveries' | 'settings' | 'payments' | 'messages' | 'notifications';
}

interface BottomNavProps {
  items: NavItem[];
}

export function BottomNav({ items }: BottomNavProps) {
  const location = useLocation();
  const navigate = useNavigate();
  const { t } = useLanguage();

  return (
    <nav
      className="fixed bottom-0 left-0 right-0 z-50 bg-card/90 backdrop-blur-lg border-t border-border/50 shadow-[0_-4px_20px_rgba(0,0,0,0.06)]"
      style={{ paddingBottom: 'env(safe-area-inset-bottom, 0px)' }}
    >
      <div className="flex items-center justify-around h-16 max-w-lg mx-auto px-2">
        {items.map((item) => {
          const Icon = item.icon;
          const active = location.pathname === item.path;
          return (
            <button
              key={item.path}
              onClick={() => navigate(item.path)}
              className={cn(
                'relative flex flex-col items-center justify-center gap-0.5 flex-1 h-full transition-colors duration-200 active:scale-95',
                active ? 'text-primary' : 'text-muted-foreground'
              )}
            >
              <div className="relative flex items-center justify-center w-12 h-7">
                {active && (
                  <motion.span
                    layoutId="nav-pill"
                    transition={{ type: 'spring', stiffness: 400, damping: 30 }}
                    className="absolute inset-0 rounded-full bg-primary/12"
                  />
                )}
                <Icon className={cn('w-5 h-5 relative transition-transform duration-200', active && 'scale-110')} strokeWidth={active ? 2.4 : 2} />
              </div>
              <span className={cn('text-[10px] font-medium', active && 'font-bold')}>{t.nav[item.labelKey]}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}

export const storeNavItems: NavItem[] = [
  { path: '/store', icon: Home, labelKey: 'home' },
  { path: '/store/deliveries', icon: Package, labelKey: 'deliveries' },
  { path: '/notifications', icon: Bell, labelKey: 'notifications' },
  { path: '/store/settings', icon: Settings, labelKey: 'settings' },
];

export const driverNavItems: NavItem[] = [
  { path: '/driver', icon: Home, labelKey: 'home' },
  { path: '/notifications', icon: Bell, labelKey: 'notifications' },
  { path: '/driver/payments', icon: Wallet, labelKey: 'payments' },
  { path: '/driver/settings', icon: Settings, labelKey: 'settings' },
];
