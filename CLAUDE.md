# Tawseel — Claude Instructions

## Identity
- User is **Attia** (Yousef Attia) — always start EVERY message with "Attia,"
- Email: yousefattia81@gmail.com

---

## ⚠️ Admin Dashboard — Separate Project
The admin dashboard is a **separate standalone project**:
- **Path:** `/Users/yousef/Claude Code websites/Tawseel-Admin/`
- **Run:** `cd` into that folder and `npm run dev` (independent Vite app)
- **Login:** `yousefattia81@gmail.com` / [see Supabase Auth dashboard — credential redacted from source]
- **All admin dashboard changes must be made in `Tawseel-Admin/src/pages/Dashboard.tsx`** — NOT in `Tawseel-Application-main/src/pages/admin/`
- The `Tawseel-Application-main` admin pages (`src/pages/admin/`) are a legacy embedded version — ignore them for new work

---

## ⚠️ DO NOT MOVE OR RENAME ANY FILES
Never move, rename, or restructure existing files or folders.
If something needs to change, edit it in place.

---

## Project Structure (do not change)

```
/Users/yousef/Claude Code websites/Tawseel-Application-main/   ← APP ROOT
├── src/                        ← React source
│   ├── index.css               ← Brand CSS vars + Cairo/Inter fonts
│   ├── App.css                 ← Minimal (Vite defaults removed)
│   ├── App.tsx                 ← Router, no SplashScreen used here
│   ├── pages/
│   │   ├── Auth.tsx            ← Login/signup — has Tawseel logo via import
│   │   ├── Index.tsx           ← Route-by-role redirect
│   │   ├── store/              ← Store user screens
│   │   ├── driver/             ← Driver screens
│   │   └── admin/              ← Admin screens
│   ├── components/
│   │   └── SplashScreen.tsx    ← Orphaned component, NOT used in App.tsx
│   └── assets/logo.svg         ← Tawseel logo SVG
├── public/
│   ├── logo.svg                ← Tawseel logo (used in HTML splash + iOS splash)
│   └── tawsel-splash.mp4       ← Splash video (used by SplashScreen.tsx if ever activated)
├── index.html                  ← Has #splash div (green + logo) shown until React mounts
├── capacitor.config.json       ← ios.backgroundColor = "#00C878"
├── tailwind.config.ts          ← fontFamily: sans=Inter, cairo/arabic=Cairo
├── scripts/
│   └── cap-sync-ios.sh         ← USE THIS instead of `npx cap sync ios` — restores all iOS fixes
└── ios/
    └── App/
        ├── App.xcodeproj       ← Open App.xcworkspace in Xcode (NOT .xcodeproj — CocoaPods generates the workspace)
        ├── CapApp-SPM/
        │   └── Package.swift   ← MUST stay exact: "8.3.0" (cap sync reverts to 8.4.0)
        └── App/
            ├── AppDelegate.swift       ← @MainActor, branded splash overlay (2.5s green+logo)
            ├── Base.lproj/
            │   ├── LaunchScreen.storyboard  ← Green bg + Splash image centered
            │   └── Main.storyboard          ← Uses CAPBridgeViewController (do NOT change class)
            └── Assets.xcassets/
                └── Splash.imageset/         ← 2732x2732 PNGs: green bg + logo centered
```

### iOS Vendored / Patched Files (NEVER overwrite with originals — `cap-sync-ios.sh` restores these)
```
node_modules/@capacitor/browser/
└── ios/Sources/BrowserPlugin/BrowserPlugin.swift  ← Full Swift 5.9 rewrite (call.reject→unimplemented, bridge?.viewController→ObjC KVC)

node_modules/@capacitor/screen-orientation/
└── ios/Sources/ScreenOrientationPlugin/ScreenOrientationPlugin.swift  ← Full Swift 5.9 rewrite

node_modules/@capacitor-firebase/authentication/
├── Package.swift               ← firebase-ios-sdk pinned to "10.0.0"..<"10.21.0", FirebaseCore removed, Google/Facebook removed
├── ios/Plugin/FirebaseAuthentication.swift         ← import FirebaseCore removed; call.reject→unimplemented; getString optional→jsObjectRepresentation
├── ios/Plugin/FirebaseAuthenticationPlugin.swift   ← same; getObject/getInt optional→jsObjectRepresentation; getConfig().getArray→getConfigJSON subscript
├── ios/Plugin/FirebaseAuthenticationHelper.swift   ← JSTypes.coerceDictionaryToJSObject→cast; linkDomain removed (firebase 10.x)
├── ios/Plugin/Handlers/AppleAuthProviderHandler.swift   ← import FirebaseCore removed; call.reject→unimplemented; bridge?.webView→KVC
├── ios/Plugin/Handlers/GameCenterAuthProviderHandler.swift  ← import FirebaseCore removed; bridge?.viewController→KVC
├── ios/Plugin/Handlers/OAuthProviderHandler.swift   ← import FirebaseCore removed; getArray(Type.self)→compactMap cast
├── ios/Plugin/Handlers/GoogleAuthProviderHandler.swift   ← import FirebaseCore removed
└── ios/Plugin/Handlers/PhoneAuthProviderHandler.swift    ← import FirebaseCore removed
```

### Capacitor 8.4.0 / Swift 5.9 incompatibilities (capacitor-swift-pm compiled with Swift 6.2)
These API methods are gated behind `$NonescapableTypes` (Swift 6 feature) and do NOT exist in Swift 5.9:
- `call.reject(msg)` → use `call.unimplemented(msg)`
- `call.getString("key")` (optional, no default) → use `call.jsObjectRepresentation["key"] as? String`
- `call.getObject("key")` → use `call.jsObjectRepresentation["key"] as? JSObject`
- `call.getInt("key")` → use `call.jsObjectRepresentation["key"] as? Int`
- `getConfig().getArray("key")` → use `getConfig().getConfigJSON()["key"] as? JSArray`
- `bridge?.webView` → use `(bridge as? NSObject)?.value(forKey: "webView") as? UIView`

**Removed plugins (do NOT re-add):**
- `@capacitor/camera` — removed 2026-06-11, replaced with `<input type="file" capture="user">`
- `onesignal-cordova-plugin` — removed 2026-06-11, push notifications not currently wired up

---

## Brand
- Primary: `#00C878` | Accent: `#FFB800` | BG: `#F7F7F5`
- Arabic/RTL font: **Cairo** | English font: **Inter**
- CSS vars in `src/index.css`; Tailwind `font-sans`=Inter, `font-cairo`/`font-arabic`=Cairo

---

## Backend
- **Supabase project:** `eurjdhzdqlurvbgyeqgg` — credentials in `.env` (gitignored)
- **Push notifications:** Firebase FCM — plugin: `@capacitor/push-notifications`, tokens stored in `device_tokens` Supabase table
- **FCM secrets in Supabase:** `FCM_SERVER_KEY`, `FCM_PROJECT_ID`
- Test store: `teststore@tawseel.app` / [credential redacted — see Supabase Auth dashboard]
- Admin: [credential redacted — change via Supabase Auth dashboard]

---

## iOS Build Rules

### ⚠️ NEVER run `npx cap sync ios` directly
Always use `scripts/cap-sync-ios.sh` — it syncs AND restores all the manual fixes that cap sync overwrites.

### After any `cap sync`, verify these 2 things:
1. `ios/App/CapApp-SPM/Package.swift` → `exact: "8.4.0"` (cap sync writes this; leave it)
2. `node_modules/@capacitor/browser/ios/Sources/BrowserPlugin/BrowserPlugin.swift` → patched (script handles this)

`cap-sync-ios.sh` also resets `Package.resolved` and DerivedData to prevent stale SPM graph errors.

### Swift 5.9 compatibility rules (Xcode 15.1)
These APIs do NOT exist in Swift 5.9 — never use them:
- `call.reject(...)` → use `call.unimplemented(...)` or `call.unavailable(...)`
- `bridge?.viewController` → use `(self.bridge as? NSObject)?.value(forKey: "viewController") as? UIViewController`
- `bridge?.portablePath(fromLocalURL:)` → use `URL(string: "capacitor://localhost/_capacitor_file_\(url.path)")`
- 1-arg optional accessors like `call.getString("key")` → use `call.getString("key", "")`

---

## Splash Screen — Current State (as of 2026-06-08)
- Splash PNGs in `Splash.imageset/` generated from `tawseel app logo 2 .png` at **500% zoom** (center-cropped), transparent bg
- AppDelegate overlay: multiplier = 1.0 (full screen width)
- LaunchScreen.storyboard: multiplier = 1.0
- App icon (`AppIcon.appiconset/AppIcon-512@2x.png`) also uses `tawseel app logo 2 .png` (200% zoom crop)
- Source logo files in project root:
  - `tawseel app logo 2 .png` ← current active logo (2000x2000)
  - `tawseel app logo.png` ← older version
  - `TAWSEEL logo trnsprt bckrund.svg` ← transparent SVG version
- `public/logo.png` and `src/assets/logo.svg` also updated to new logo

## Pending Tasks
- ⚠️ Test payment flow end-to-end on device: add card → SFSafariViewController opens → pay → browser closes → card saved in DB
- ⚠️ Test driver signup on device: OTP → onboarding → submit (should NOT bounce back to login)
- ⚠️ Create at least one active delivery zone via Admin Dashboard → Zones tab before testing orders: draw polygon, set km_ranges with prices. The active pricing path uses `delivery_zones.km_ranges` — NOT `delivery_pricing`. The Prices tab (delivery_pricing) is a legacy reference table not used in the current quote flow.
- Font visual audit across all screens (Cairo for Arabic, Inter for English)
- ⚠️ Verify splash screen logo size looks correct on device

---

## Memory File Location
`/Users/yousef/.claude/projects/-Users-yousef/memory/project_tawseel.md`
Update this after significant changes.
