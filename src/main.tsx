import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import "./index.css";
import { initPushNotifications } from "./lib/pushNotifications";

// Lock to portrait and initialize push notifications on native platforms
(async () => {
  try {
    const { Capacitor } = await import("@capacitor/core");
    if (Capacitor.isNativePlatform()) {
      const { ScreenOrientation } = await import("@capacitor/screen-orientation");
      await ScreenOrientation.lock({ orientation: "portrait" });
      document.documentElement.classList.add("capacitor-native");

      // Initialize push notifications (Firebase FCM / APNs)
      await initPushNotifications();
    }
  } catch (e) {
    // No-op on web
  }
})();

createRoot(document.getElementById("root")!).render(<App />);
