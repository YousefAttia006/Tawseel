#!/bin/bash
# Use instead of `npx cap sync ios` — syncs then restores all manual iOS fixes.
set -e
REPO="$(cd "$(dirname "$0")/.." && pwd)"

echo "→ Building web..."
npm run build --prefix "$REPO"

echo "→ Running cap sync ios..."
cd "$REPO" && npx cap sync ios

echo "→ Keeping capacitor-swift-pm at 8.4.0 (cap sync default, Xcode 15 compatible)..."

echo "→ Applying Swift 5.9 patches to browser plugin..."
BROWSER_PLUGIN="$REPO/node_modules/@capacitor/browser/ios/Sources/BrowserPlugin/BrowserPlugin.swift"
python3 - "$BROWSER_PLUGIN" <<'PYEOF'
import sys
path = sys.argv[1]
with open(path, 'r') as f: src = f.read()
if 'call.reject(' in src or 'bridge?.viewController' in src or 'fromHex:' in src:
    patched = '''import Foundation
import Capacitor

@objc(CAPBrowserPlugin)
public class CAPBrowserPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CAPBrowserPlugin"
    public let jsName = "Browser"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "close", returnType: CAPPluginReturnPromise)
    ]
    private let implementation = Browser()

    private var rootViewController: UIViewController? {
        return (self.bridge as? NSObject)?.value(forKey: "viewController") as? UIViewController
    }

    @objc func open(_ call: CAPPluginCall) {
        let urlString = call.getString("url", "")
        guard !urlString.isEmpty, let url = URL(string: urlString) else {
            call.unimplemented("Must provide a valid URL to open")
            return
        }
        guard implementation.prepare(for: url, withTint: nil, modalPresentation: .fullScreen),
              let viewController = implementation.viewController else {
            call.unimplemented("Unable to display URL")
            return
        }
        implementation.browserEventDidOccur = { [weak self] (event) in
            if event == .finished {
                self?.rootViewController?.dismiss(animated: true, completion: {
                    self?.notifyListeners(event.listenerEvent, data: nil)
                })
            } else {
                self?.notifyListeners(event.listenerEvent, data: nil)
            }
        }
        DispatchQueue.main.async { [weak self] in
            self?.rootViewController?.present(viewController, animated: true, completion: {
                call.resolve()
            })
        }
    }

    @objc func close(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            if self?.implementation.viewController != nil {
                self?.rootViewController?.dismiss(animated: true) {
                    call.resolve()
                    self?.implementation.cleanup()
                }
            } else {
                call.resolve()
            }
        }
    }
}

private extension BrowserEvent {
    var listenerEvent: String {
        switch self {
        case .loaded:
            return "browserPageLoaded"
        case .finished:
            return "browserFinished"
        }
    }
}
'''
    with open(path, 'w') as f: f.write(patched)
    print("  Applied Swift 5.9 fix to BrowserPlugin.swift")
PYEOF

echo "→ Applying Swift 5.9 patches to push-notifications plugin..."
PUSH_HANDLER="$REPO/node_modules/@capacitor/push-notifications/ios/Sources/PushNotificationsPlugin/PushNotificationsHandler.swift"
PUSH_PLUGIN="$REPO/node_modules/@capacitor/push-notifications/ios/Sources/PushNotificationsPlugin/PushNotificationsPlugin.swift"
sed -i '' 's/self\.plugin?\.getConfig()\.getArray("presentationOptions") as? \[String\]/plugin?.bridge?.config.getPluginConfig("PushNotifications").getConfigJSON()\["presentationOptions"\] as? [String]/' "$PUSH_HANDLER" 2>/dev/null || true
python3 -c "
import re, sys
with open('$PUSH_HANDLER', 'r') as f: src = f.read()
if 'JSTypes.coerceDictionaryToJSObject' in src:
    src = re.sub(
        r'\"data\": JSTypes\.coerceDictionaryToJSObject\(request\.content\.userInfo\) \?\? \[:\]',
        '\"data\": (request.content.userInfo as? [String: Any]) ?? [:]',
        src
    )
    with open('$PUSH_HANDLER', 'w') as f: f.write(src)
" 2>/dev/null || true
sed -i '' 's/call\.reject(/call.unimplemented(/g' "$PUSH_PLUGIN" 2>/dev/null || true
sed -i '' 's/call\.getArray("notifications", JSObject\.self)/call.getArray("notifications", [] as JSArray).compactMap { \$0 as? JSObject } as JSArray?/' "$PUSH_PLUGIN" 2>/dev/null || true

echo "→ Re-injecting plugins into packageClassList (cap sync may drop custom entries)..."
IOS_CONFIG="$REPO/ios/App/App/capacitor.config.json"
python3 - "$IOS_CONFIG" <<'PYEOF'
import json, sys
path = sys.argv[1]
with open(path) as f: cfg = json.load(f)
lst = cfg.setdefault("packageClassList", [])
needed = ["PaymobPlugin"]
changed = False
for plugin in needed:
    if plugin not in lst:
        lst.append(plugin)
        print(f"  Added {plugin} to packageClassList")
        changed = True
if not changed:
    print("  All plugins already present")
if changed:
    with open(path, 'w') as f: json.dump(cfg, f, indent=2)
PYEOF

echo "→ Running pod install (Paymob SDK)..."
cd "$REPO/ios/App" && LANG=en_US.UTF-8 pod install --silent || echo "  ⚠ pod install failed — run manually: cd ios/App && LANG=en_US.UTF-8 pod install"

echo "✓ All done — open App.xcworkspace in Xcode (NOT .xcodeproj) and build with ⌘R"
