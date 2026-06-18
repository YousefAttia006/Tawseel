import UIKit
import Capacitor
import FirebaseCore

@UIApplicationMain
@MainActor
class AppDelegate: UIResponder, UIApplicationDelegate {

    var window: UIWindow?

    // Brand green: #00C878
    private let brandGreen = UIColor(red: 0, green: 200/255.0, blue: 120/255.0, alpha: 1)

    func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        FirebaseApp.configure()
        // Show branded splash overlay immediately — hides the white Capacitor loading screen
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
            self.showSplashOverlay()
        }
        return true
    }

    // MARK: - Branded Splash Overlay

    private func showSplashOverlay() {
        guard let window = UIApplication.shared.windows.first(where: { $0.isKeyWindow }) else { return }

        let overlay = UIView(frame: window.bounds)
        overlay.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        overlay.backgroundColor = brandGreen
        overlay.tag = 88881

        let logo = UIImageView(image: UIImage(named: "Splash"))
        logo.contentMode = .scaleAspectFit
        logo.translatesAutoresizingMaskIntoConstraints = false
        overlay.addSubview(logo)

        NSLayoutConstraint.activate([
            logo.centerXAnchor.constraint(equalTo: overlay.centerXAnchor),
            logo.centerYAnchor.constraint(equalTo: overlay.centerYAnchor),
            logo.widthAnchor.constraint(equalTo: overlay.widthAnchor, multiplier: 1.0),
            logo.heightAnchor.constraint(equalTo: logo.widthAnchor)
        ])

        window.addSubview(overlay)
        window.bringSubviewToFront(overlay)

        // Also hide Capacitor's spinner if it is visible
        hideCAPSpinner(in: window)

        // Dismiss after web content has had time to load
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) {
            self.dismissSplashOverlay()
        }
    }

    private func dismissSplashOverlay() {
        guard let window = UIApplication.shared.windows.first(where: { $0.isKeyWindow }),
              let overlay = window.viewWithTag(88881), overlay.alpha > 0 else { return }
        UIView.animate(withDuration: 0.4, delay: 0, options: .curveEaseOut) {
            overlay.alpha = 0
        } completion: { _ in
            overlay.removeFromSuperview()
        }
    }

    private func hideCAPSpinner(in view: UIView) {
        for sub in view.subviews {
            if sub is UIActivityIndicatorView {
                sub.removeFromSuperview()
            } else {
                hideCAPSpinner(in: sub)
            }
        }
    }

    // MARK: - Push Notification Registration (forwards to Capacitor push plugin)

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        NotificationCenter.default.post(
            name: Notification.Name.capacitorDidRegisterForRemoteNotifications,
            object: deviceToken
        )
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        NotificationCenter.default.post(
            name: Notification.Name.capacitorDidFailToRegisterForRemoteNotifications,
            object: error
        )
    }

    func applicationWillResignActive(_ application: UIApplication) {}
    func applicationDidEnterBackground(_ application: UIApplication) {}
    func applicationWillEnterForeground(_ application: UIApplication) {}
    func applicationDidBecomeActive(_ application: UIApplication) {}
    func applicationWillTerminate(_ application: UIApplication) {}

    func application(_ app: UIApplication, open url: URL, options: [UIApplication.OpenURLOptionsKey: Any] = [:]) -> Bool {
        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)
    }

    func application(_ application: UIApplication, continue userActivity: NSUserActivity, restorationHandler: @escaping ([UIUserActivityRestoring]?) -> Void) -> Bool {
        return false
    }

}
