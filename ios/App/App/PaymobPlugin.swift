import UIKit
import Capacitor
import PaymobSDK

@objc(PaymobPlugin)
public class PaymobPlugin: CAPPlugin, CAPBridgedPlugin, PaymobSDKDelegate {
    public let identifier = "PaymobPlugin"
    public let jsName = "Paymob"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "pay", returnType: CAPPluginReturnPromise),
    ]

    private var pendingCall: CAPPluginCall?
    private var paymobSDK: PaymobSDK?

    @objc func pay(_ call: CAPPluginCall) {
        let publicKey       = call.getString("publicKey", "")
        let clientSecret    = call.getString("clientSecret", "")
        let showSaveCard    = call.getBool("showSaveCard", false)
        let saveCardDefault = call.getBool("saveCardDefault", false)

        guard !publicKey.isEmpty, !clientSecret.isEmpty else {
            call.unimplemented("publicKey and clientSecret are required")
            return
        }

        pendingCall = call

        DispatchQueue.main.async { [weak self] in
            guard let self = self,
                  let vc = (self.bridge as? NSObject)?.value(forKey: "viewController") as? UIViewController else {
                call.unimplemented("No view controller available")
                return
            }

            let sdk = PaymobSDK()
            sdk.delegate = self
            sdk.paymobSDKCustomization.showSaveCard    = showSaveCard
            sdk.paymobSDKCustomization.saveCardDefault  = saveCardDefault
            sdk.paymobSDKCustomization.buttonBackgroundColor = UIColor(
                red: 0, green: 200/255.0, blue: 120/255.0, alpha: 1
            )
            sdk.paymobSDKCustomization.buttonTextColor = UIColor.white
            self.paymobSDK = sdk

            do {
                try sdk.presentPayVC(
                    VC: vc,
                    PublicKey: publicKey,
                    ClientSecret: clientSecret
                )
            } catch {
                self.pendingCall = nil
                self.paymobSDK  = nil
                call.unimplemented("Failed to present payment: \(error.localizedDescription)")
            }
        }
    }

    // MARK: - PaymobSDKDelegate

    public func transactionAccepted(transactionDetails: [String: Any]) {
        let txId = transactionDetails["id"] as? String ?? ""
        pendingCall?.resolve(["status": "successful", "transactionId": txId])
        pendingCall = nil
        paymobSDK  = nil
    }

    public func transactionRejected(message: String) {
        pendingCall?.resolve(["status": "rejected", "errorMessage": message.isEmpty ? "Payment was declined" : message])
        pendingCall = nil
        paymobSDK  = nil
    }

    public func transactionPending() {
        pendingCall?.resolve(["status": "pending"])
        pendingCall = nil
        paymobSDK  = nil
    }
}
