# AgyLink iOS Native Shell (`apps/ios`)

Lightweight SwiftUI + `WKWebView` + `LocalAuthentication` native iOS wrapper for **AgyLink**:

- **Direct Dynamic Island Face ID**: Uses `LAContext.evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics)` directly on launch and background wake, eliminating Safari/WebKit's mandatory WebAuthn passkey bottom confirmation sheet.
- **Zero-Rebuild UI Updates**: Loads your live self-hosted AgyLink PWA endpoint (`https://<your-relay>/agy/`) with full WebSocket E2EE, microphone voice input, camera QR pairing, photo upload, Dynamic Island status-bar color sync, and multitasking switcher privacy shield.
- **Strict Origin Isolation**: The `agyNative` WebKit script bridge is injected and accepted strictly for the configured server origin.

## Install Prebuilt `.ipa` (Windows / macOS, No Xcode Needed)

1. Download `AgyLink-iOS.ipa` from the [`ios-latest` GitHub Release](../../releases/tag/ios-latest).
2. Install onto your iPhone using **Sideloadly** (Windows or macOS) or **AltStore / SideStore** with your Apple ID.
3. On first launch, either:
   - Scan your computer's `agy-link pair` QR code directly inside the app (configures server URL + completes E2EE pairing in one step), or
   - Open your existing browser AgyLink **Settings → 在 iOS 原生应用中打开并同步连接** (`agylink://connect?url=...`).

## Build Locally with Xcode (macOS)

```bash
cd apps/ios
brew install xcodegen
xcodegen generate
open AgyLink.xcodeproj
```

Select your Apple ID Personal Team under **Signing & Capabilities**, connect your iPhone, and press **Run (`⌘R`)**.
