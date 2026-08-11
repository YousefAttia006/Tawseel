import { type ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { useAuth } from "@/hooks/useAuth";
import { Loader2 } from "lucide-react";

interface Props {
  children: ReactNode;
}

/**
 * Guards all protected routes.
 * - No session → /auth
 * - must_change_password = true → /create-new-password
 * - Otherwise → renders children
 */
export default function RequireVerified({ children }: Props) {
  const { user, role, loading, authStatus, mustChangePassword, mustChangePasswordLoading } = useAuth();
  const location = useLocation();

  // Only redirect to /auth when Supabase has CONFIRMED there is no session.
  // While the session is still loading/unknown (e.g. a restore timeout) we keep
  // showing a spinner instead of bouncing the user to the login screen.
  if (authStatus === 'unauthenticated') {
    return <Navigate to="/auth" replace state={{ from: location }} />;
  }

  if (loading || mustChangePasswordLoading || !user) {
    return (
      <div className="min-h-[100dvh] flex items-center justify-center bg-background">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  // Admins are never subject to forced password change via this guard
  if (mustChangePassword && role !== 'admin' && location.pathname !== '/create-new-password') {
    return <Navigate to="/create-new-password" replace />;
  }

  return <>{children}</>;
}
