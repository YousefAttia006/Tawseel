#!/bin/bash
# Use instead of `npx cap sync ios` — syncs then restores all manual iOS fixes.
set -e
REPO="$(cd "$(dirname "$0")/.." && pwd)"

echo "→ Building web..."
npm run build --prefix "$REPO"

echo "→ Running cap sync ios..."
cd "$REPO" && npx cap sync ios

echo "→ Patching @capacitor-firebase/authentication Package.swift for Xcode 15 (firebase-ios-sdk 11.x, no Google/Facebook)..."
FIREBASE_AUTH_PKG="$REPO/node_modules/@capacitor-firebase/authentication/Package.swift"
python3 - "$FIREBASE_AUTH_PKG" <<'PYEOF'
import sys, re
path = sys.argv[1]
with open(path) as f: src = f.read()
# Replace firebase-ios-sdk 12.x → 11.x
src = re.sub(r'\.upToNextMajor\(from: "1[0-9]\.[^"]+"\)', '"10.0.0"..<"10.21.0"', src)
src = re.sub(r'\.upToNextMajor\(from: "10\.0\.0"\)', '"10.0.0"..<"10.21.0"', src)
# Remove GoogleSignIn-iOS and facebook-ios-sdk package deps
src = re.sub(r'\s*\.package\(url: "https://github\.com/google/GoogleSignIn-iOS"[^\n]+\n', '\n', src)
src = re.sub(r'\s*\.package\(url: "https://github\.com/facebook/facebook-ios-sdk[^\n]+\n', '\n', src)
# Remove GoogleSignIn, FacebookCore, FacebookLogin target deps
src = re.sub(r'\s*\.product\(name: "GoogleSignIn"[^\n]+\n', '\n', src)
src = re.sub(r'\s*\.product\(name: "FacebookCore"[^\n]+\n', '\n', src)
src = re.sub(r'\s*\.product\(name: "FacebookLogin"[^\n]+\n', '\n', src)
src = re.sub(r'\s*,?\s*\.product\(name: "FirebaseCore"[^\n]+\n', '\n', src)
# Remove swiftSettings block
src = re.sub(r',\s*swiftSettings: \[[^\]]+\]', '', src)
with open(path, 'w') as f: f.write(src)
print("  Patched firebase auth Package.swift for Xcode 15 compatibility")
PYEOF

echo "→ Keeping capacitor-swift-pm at 8.4.0 (cap sync default, Xcode 15 compatible)..."

echo "→ Removing stale Package.resolved files (let Xcode regenerate)..."
RESOLVED_DIR="$REPO/ios/App/App.xcodeproj/project.xcworkspace/xcshareddata/swiftpm"
rm -f "$RESOLVED_DIR/Package.resolved"
rm -f "$REPO/ios/App/CapApp-SPM/Package.resolved"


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
# Fix: replace getConfig().getArray with getConfigJSON lookup (Swift 5.9 compat)
sed -i '' 's/self\.plugin?\.getConfig()\.getArray("presentationOptions") as? \[String\]/plugin?.bridge?.config.getPluginConfig("PushNotifications").getConfigJSON()\["presentationOptions"\] as? [String]/' "$PUSH_HANDLER" 2>/dev/null || true
# Fix: replace JSTypes.coerceDictionaryToJSObject (not available in Swift 5.9)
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
# Fix: replace call.reject with call.unimplemented in plugin file
sed -i '' 's/call\.reject(/call.unimplemented(/g' "$PUSH_PLUGIN" 2>/dev/null || true
# Fix: replace call.getArray("notifications", JSObject.self)
sed -i '' 's/call\.getArray("notifications", JSObject\.self)/call.getArray("notifications", [] as JSArray).compactMap { \$0 as? JSObject } as JSArray?/' "$PUSH_PLUGIN" 2>/dev/null || true

echo "→ Patching @capacitor-firebase/authentication for Xcode 15.1 / Swift 5.9 / Capacitor 8.4.0..."
PLUGIN_DIR="$REPO/node_modules/@capacitor-firebase/authentication/ios/Plugin"
python3 - "$PLUGIN_DIR" <<'PYEOF'
import sys, os, re

plugin_dir = sys.argv[1]

def patch_swift59_api(src):
    # .reject(X, Y) → .unimplemented(X) — reject gated behind $NonescapableTypes in Capacitor 8.4.0
    src = re.sub(r'(\w+)\.reject\(([^,)]+),\s*[^)]+\)', lambda m: f'{m.group(1)}.unimplemented({m.group(2).strip()})', src)
    src = re.sub(r'(\w+)\.reject\(([^)]+)\)', lambda m: f'{m.group(1)}.unimplemented({m.group(2).strip()})', src)
    # Optional getters (no default arg) are also gated — use jsObjectRepresentation instead
    src = re.sub(r'call\.getString\("([^"]+)"\)(?!\s*,)', lambda m: f'call.jsObjectRepresentation["{m.group(1)}"] as? String', src)
    src = re.sub(r'call\.getObject\("([^"]+)"\)', lambda m: f'call.jsObjectRepresentation["{m.group(1)}"] as? JSObject', src)
    src = re.sub(r'call\.getInt\("([^"]+)"\)', lambda m: f'call.jsObjectRepresentation["{m.group(1)}"] as? Int', src)
    # PluginConfig.getArray also gated — use getConfigJSON subscript
    src = re.sub(r'getConfig\(\)\.getArray\("([^"]+)"\)\s*as\?\s*\[String\]',
                 lambda m: f'getConfig().getConfigJSON()["{m.group(1)}"] as? [String]', src)
    src = re.sub(r'getConfig\(\)\.getArray\("([^"]+)"\)',
                 lambda m: f'getConfig().getConfigJSON()["{m.group(1)}"] as? JSArray', src)
    return src

# 1. Remove import FirebaseCore from all plugin files (not an exported SPM product in firebase 10.x)
for rel in [
    "FirebaseAuthentication.swift", "FirebaseAuthenticationPlugin.swift",
    "Handlers/AppleAuthProviderHandler.swift", "Handlers/GameCenterAuthProviderHandler.swift",
    "Handlers/GoogleAuthProviderHandler.swift", "Handlers/OAuthProviderHandler.swift",
    "Handlers/PhoneAuthProviderHandler.swift",
]:
    path = os.path.join(plugin_dir, rel)
    if not os.path.exists(path): continue
    with open(path) as f: src = f.read()
    p = re.sub(r'import FirebaseCore\n', '', src)
    if p != src:
        with open(path, 'w') as f: f.write(p)
        print(f"  Removed import FirebaseCore from {rel}")

# 2. FirebaseAuthentication.swift: remove redundant configure() (AppDelegate already calls it)
#    + patch Swift 5.9 API incompatibilities
fa = os.path.join(plugin_dir, "FirebaseAuthentication.swift")
if os.path.exists(fa):
    with open(fa) as f: src = f.read()
    p = re.sub(r'\s*if FirebaseApp\.app\(\) == nil \{\s*\n\s*FirebaseApp\.configure\(\)\s*\n\s*\}\s*\n', '\n', src)
    p = patch_swift59_api(p)
    if p != src:
        with open(fa, 'w') as f: f.write(p)
        print("  Patched FirebaseAuthentication.swift")

# 3. FirebaseAuthenticationPlugin.swift: patch Swift 5.9 API
fp = os.path.join(plugin_dir, "FirebaseAuthenticationPlugin.swift")
if os.path.exists(fp):
    with open(fp) as f: src = f.read()
    p = patch_swift59_api(src)
    if p != src:
        with open(fp, 'w') as f: f.write(p)
        print("  Patched FirebaseAuthenticationPlugin.swift")

# 4. AppleAuthProviderHandler: patch reject + bridge?.webView → KVC
apple = os.path.join(plugin_dir, "Handlers/AppleAuthProviderHandler.swift")
if os.path.exists(apple):
    with open(apple) as f: src = f.read()
    p = patch_swift59_api(src)
    p = p.replace(
        'return (self.pluginImplementation.getPlugin().bridge?.webView?.window)!',
        'let bridge = self.pluginImplementation.getPlugin().bridge as? NSObject\n'
        '        let webView = bridge?.value(forKey: "webView") as? UIView\n'
        '        return (webView?.window ?? UIApplication.shared.windows.first)!'
    )
    if p != src:
        with open(apple, 'w') as f: f.write(p)
        print("  Patched AppleAuthProviderHandler.swift")

# 5. GameCenterAuthProviderHandler: bridge?.viewController → KVC
gc = os.path.join(plugin_dir, "Handlers/GameCenterAuthProviderHandler.swift")
if os.path.exists(gc):
    with open(gc) as f: src = f.read()
    p = src.replace(
        'self.pluginImplementation.getPlugin().bridge?.viewController?.present(viewController, animated: true, completion: nil)',
        'if let bridge = self.pluginImplementation.getPlugin().bridge as? NSObject,\n'
        '                       let vc = bridge.value(forKey: "viewController") as? UIViewController {\n'
        '                        vc.present(viewController, animated: true, completion: nil)\n'
        '                    }'
    )
    if p != src:
        with open(gc, 'w') as f: f.write(p)
        print("  Patched GameCenterAuthProviderHandler.swift")

# 6. OAuthProviderHandler: fix getArray(Type.self) overload — use compactMap instead
oa = os.path.join(plugin_dir, "Handlers/OAuthProviderHandler.swift")
if os.path.exists(oa):
    with open(oa) as f: src = f.read()
    p = src.replace(
        'call.getArray("customParameters", JSObject.self) ?? []',
        'call.getArray("customParameters", [] as JSArray).compactMap { $0 as? JSObject }'
    ).replace(
        'call.getArray("scopes", String.self) ?? []',
        'call.getArray("scopes", [] as JSArray).compactMap { $0 as? String }'
    )
    if p != src:
        with open(oa, 'w') as f: f.write(p)
        print("  Patched OAuthProviderHandler.swift")

# 7. FirebaseAuthenticationHelper: JSTypes (not in Capacitor 8) + linkDomain (firebase 11+ only)
helper = os.path.join(plugin_dir, "FirebaseAuthenticationHelper.swift")
if os.path.exists(helper):
    with open(helper) as f: src = f.read()
    p = src.replace(
        'JSTypes.coerceDictionaryToJSObject(profile) ?? [:]',
        '(profile as? JSObject) ?? JSObject()'
    )
    p = re.sub(r'\s*if let linkDomain = settings\["linkDomain"\] as\? String \{[^}]+\}',
               '\n        // linkDomain added in firebase-ios-sdk 11+; skipped for 10.x compat', p)
    if p != src:
        with open(helper, 'w') as f: f.write(p)
        print("  Patched FirebaseAuthenticationHelper.swift")

print("  Firebase auth plugin patching complete")
PYEOF

echo "→ Re-injecting plugins into packageClassList (cap sync may drop custom entries)..."
IOS_CONFIG="$REPO/ios/App/App/capacitor.config.json"
python3 - "$IOS_CONFIG" <<'PYEOF'
import json, sys
path = sys.argv[1]
with open(path) as f: cfg = json.load(f)
lst = cfg.setdefault("packageClassList", [])
needed = ["PaymobPlugin", "FirebaseAuthenticationPlugin"]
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
