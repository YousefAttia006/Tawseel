import UIKit
import Capacitor

// CAPBridgeViewController.bridge requires Swift 6's $NonescapableTypes and is unavailable
// in Swift 5.9 (Xcode 15.1). Access via ObjC runtime instead.
@MainActor
class MainViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        let bridgeObj = (self as NSObject).value(forKey: "bridge") as AnyObject
        let sel = NSSelectorFromString("registerPluginType:")
        if bridgeObj.responds(to: sel) {
            _ = bridgeObj.perform(sel, with: PaymobPlugin.self as AnyObject)
        }
    }
}
