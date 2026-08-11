import { Toaster } from "@/components/ui/toaster";
import { Toaster as Sonner } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { HashRouter, Routes, Route, Navigate } from "react-router-dom";
import { LanguageProvider } from "@/i18n/LanguageContext";
import Index from "./pages/Index";
import StoreDashboard from "./pages/store/StoreDashboard";
import CreateDelivery from "./pages/store/CreateDelivery";
import TrackDelivery from "./pages/store/TrackDelivery";
import StoreDeliveries from "./pages/store/StoreDeliveries";
import StoreSettings from "./pages/store/StoreSettings";
import StoreSettingsInfo from "./pages/store/StoreSettingsInfo";
import StoreSettingsPayment from "./pages/store/StoreSettingsPayment";
import StoreTerms from "./pages/store/StoreTerms";
import StorePrivacy from "./pages/store/StorePrivacy";
import StoreContact from "./pages/store/StoreContact";
import StoreCredit from "./pages/store/StoreCredit";
import DriverDashboard from "./pages/driver/DriverDashboard";
import DriverOnboarding from "./pages/driver/DriverOnboarding";
import DriverApprovalStatus from "./pages/driver/DriverApprovalStatus";
import DriverCongrats from "./pages/driver/DriverCongrats";
import DriverPayoutSetup from "./pages/driver/DriverPayoutSetup";
import DriverPayments from "./pages/driver/DriverPayments";
import DriverSettings from "./pages/driver/DriverSettings";
import DriverSettingsInfo from "./pages/driver/DriverSettingsInfo";
import DriverTerms from "./pages/driver/DriverTerms";
import DriverPrivacy from "./pages/driver/DriverPrivacy";
import DriverContact from "./pages/driver/DriverContact";
import DriverWallet from "./pages/driver/DriverWallet";
import AdminLogin from "./pages/admin/AdminLogin";
import AdminDashboard from "./pages/admin/AdminDashboard";
import ChatRoom from "./pages/ChatRoom";
import Messages from "./pages/Messages";
import Notifications from "./pages/Notifications";
import Auth from "./pages/Auth";
import ForgotPassword from "./pages/ForgotPassword";
import CreateNewPassword from "./pages/CreateNewPassword";
import PaymentComplete from "./pages/PaymentComplete";
import NotFound from "./pages/NotFound";
import RequireVerified from "./components/RequireVerified";
import { AuthProvider } from "@/hooks/useAuth";
import { useEffect } from "react";
import { initPushNotifications } from "@/lib/pushNotifications";

const queryClient = new QueryClient();

const App = () => {
  useEffect(() => { initPushNotifications(); }, []);
  return (
  <QueryClientProvider client={queryClient}>
    <LanguageProvider>
      <TooltipProvider>
        <Toaster />
        <Sonner />
        <AuthProvider>
        <HashRouter>
          <Routes>
            <Route path="/" element={<Index />} />
            <Route path="/auth" element={<Auth />} />
            <Route path="/forgot-password" element={<ForgotPassword />} />
            <Route path="/create-new-password" element={<RequireVerified><CreateNewPassword /></RequireVerified>} />
            <Route path="/payment-complete/:intentId" element={<PaymentComplete />} />
            <Route path="/welcome" element={<Navigate to="/auth" replace />} />
            {/* Store routes */}
            <Route path="/store" element={<RequireVerified><StoreDashboard /></RequireVerified>} />
            <Route path="/store/create" element={<RequireVerified><CreateDelivery /></RequireVerified>} />
            <Route path="/store/track/:id" element={<RequireVerified><TrackDelivery /></RequireVerified>} />
            <Route path="/store/deliveries" element={<RequireVerified><StoreDeliveries /></RequireVerified>} />
            <Route path="/store/settings" element={<RequireVerified><StoreSettings /></RequireVerified>} />
            <Route path="/store/settings/info" element={<RequireVerified><StoreSettingsInfo /></RequireVerified>} />
            <Route path="/store/settings/payment" element={<RequireVerified><StoreSettingsPayment /></RequireVerified>} />
            <Route path="/store/settings/terms" element={<RequireVerified><StoreTerms /></RequireVerified>} />
            <Route path="/store/settings/privacy" element={<RequireVerified><StorePrivacy /></RequireVerified>} />
            <Route path="/store/settings/contact" element={<RequireVerified><StoreContact /></RequireVerified>} />
            <Route path="/store/settings/credit" element={<RequireVerified><StoreCredit /></RequireVerified>} />
            {/* Driver routes */}
            <Route path="/driver" element={<RequireVerified><DriverDashboard /></RequireVerified>} />
            <Route path="/driver/onboarding" element={<RequireVerified><DriverOnboarding /></RequireVerified>} />
            <Route path="/driver/status" element={<RequireVerified><DriverApprovalStatus /></RequireVerified>} />
            <Route path="/driver/congrats" element={<RequireVerified><DriverCongrats /></RequireVerified>} />
            <Route path="/driver/payout" element={<RequireVerified><DriverPayoutSetup /></RequireVerified>} />
            <Route path="/driver/payments" element={<RequireVerified><DriverPayments /></RequireVerified>} />
            <Route path="/driver/settings" element={<RequireVerified><DriverSettings /></RequireVerified>} />
            <Route path="/driver/settings/info" element={<RequireVerified><DriverSettingsInfo /></RequireVerified>} />
            <Route path="/driver/settings/terms" element={<RequireVerified><DriverTerms /></RequireVerified>} />
            <Route path="/driver/settings/privacy" element={<RequireVerified><DriverPrivacy /></RequireVerified>} />
            <Route path="/driver/settings/contact" element={<RequireVerified><DriverContact /></RequireVerified>} />
            <Route path="/driver/wallet" element={<RequireVerified><DriverWallet /></RequireVerified>} />
            {/* Messaging */}
            <Route path="/messages" element={<RequireVerified><Messages /></RequireVerified>} />
            <Route path="/messages/:id" element={<RequireVerified><ChatRoom /></RequireVerified>} />
            {/* Notifications */}
            <Route path="/notifications" element={<RequireVerified><Notifications /></RequireVerified>} />
            {/* Admin — same auth page, role-based redirect handles it */}
            <Route path="/admin/login" element={<AdminLogin />} />
            <Route path="/admin" element={<AdminDashboard />} />
            {/* Catch-all */}
            <Route path="*" element={<NotFound />} />
          </Routes>
        </HashRouter>
        </AuthProvider>
      </TooltipProvider>
    </LanguageProvider>
  </QueryClientProvider>
  );
};

export default App;
