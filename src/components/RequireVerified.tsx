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
  const { user, role, loading, mustChangePassword, mustChangePasswordLoading } = useAuth();
  const location = useLocation();

  if (loading || mustChangePasswordLoading) {
    return (
      <div className="min-h-[100dvh] flex items-center justify-center bg-background">
        <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (!user) {
    return <Navigate to="/auth" replace state={{ from: location }} />;
  }

  // Admins are never subject to forced password change via this guard
  if (mustChangePassword && role !== 'admin' && location.pathname !== '/create-new-password') {
    return <Navigate to="/create-new-password" replace />;
  }

  return <>{children}</>;
}
