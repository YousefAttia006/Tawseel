import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';

/**
 * Enables iOS-style swipe-right-from-left-edge to go back.
 * Call this at the top of any page that has a back button.
 *
 * @param onBack  Optional custom callback — defaults to navigate(-1)
 * @param enabled Set to false to disable (e.g. on root/dashboard pages)
 */
export function useSwipeBack(onBack?: () => void, enabled = true) {
  const navigate = useNavigate();

  useEffect(() => {
    if (!enabled) return;

    let startX = 0;
    let startY = 0;
    let active = false;

    const onTouchStart = (e: TouchEvent) => {
      const touch = e.touches[0];
      startX = touch.clientX;
      startY = touch.clientY;
      // Only trigger from within the left 30px edge
      active = startX <= 30;
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (!active) return;
      const touch = e.changedTouches[0];
      const dx = touch.clientX - startX;
      const dy = Math.abs(touch.clientY - startY);
      // Swipe right ≥ 60px, mostly horizontal (dy < dx)
      if (dx >= 60 && dy < dx) {
        active = false;
        if (onBack) onBack();
        else navigate(-1);
      }
    };

    document.addEventListener('touchstart', onTouchStart, { passive: true });
    document.addEventListener('touchend', onTouchEnd, { passive: true });

    return () => {
      document.removeEventListener('touchstart', onTouchStart);
      document.removeEventListener('touchend', onTouchEnd);
    };
  }, [enabled, navigate, onBack]);
}
