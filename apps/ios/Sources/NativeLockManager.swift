import Combine
import Foundation
import LocalAuthentication

@MainActor
final class NativeLockManager: ObservableObject {
    private static let bioEnabledKey = "agy_native_bio_enabled_v1"
    private static let relockMinutesKey = "agy_native_relock_minutes_v2"
    private static let lastUnlockedAtKey = "agy_native_last_unlocked_at_v1"
    private static let defaultRelockMinutes = 10_080

    @Published private(set) var biometricSupported: Bool
    @Published private(set) var biometricEnabled: Bool
    @Published private(set) var relockMinutes: Int
    @Published private(set) var isLocked: Bool
    @Published private(set) var isAuthenticating: Bool = false
    @Published private(set) var showPrivacyBlurForSwitcher: Bool = false
    @Published private(set) var lastErrorMessage: String?

    private var backgroundedAt: Date?
    private var shouldAutoPromptOnActive: Bool = false

    init() {
        let bioSupported = Self.checkHardwareBiometricSupport()
        let deviceOwnerSupported = Self.checkDeviceOwnerAuthSupport()
        let effectiveRelock: Int
        if UserDefaults.standard.object(forKey: Self.relockMinutesKey) != nil {
            let savedRelock = UserDefaults.standard.integer(forKey: Self.relockMinutesKey)
            effectiveRelock = max(0, min(savedRelock, 10_080))
        } else {
            effectiveRelock = Self.defaultRelockMinutes
        }

        let enabled: Bool
        if UserDefaults.standard.object(forKey: Self.bioEnabledKey) == nil {
            // Enabled out of the box when hardware Face ID / Touch ID is available
            enabled = bioSupported
        } else {
            // Preserve user's saved lock policy even if Face ID permission is later revoked in iOS Settings
            // (falling back securely to iPhone device passcode instead of unlocking unauthenticated!)
            enabled = UserDefaults.standard.bool(forKey: Self.bioEnabledKey) && (bioSupported || deviceOwnerSupported)
        }

        let needsInitialLock = enabled && Self.isUnlockExpired(relockMinutes: effectiveRelock)
        self.biometricSupported = bioSupported || deviceOwnerSupported
        self.biometricEnabled = enabled
        self.relockMinutes = effectiveRelock
        self.isLocked = needsInitialLock
        self.shouldAutoPromptOnActive = needsInitialLock
    }

    private static func isUnlockExpired(relockMinutes: Int, now: TimeInterval = Date().timeIntervalSince1970) -> Bool {
        if relockMinutes <= 0 {
            return true
        }
        guard let lastAt = UserDefaults.standard.object(forKey: Self.lastUnlockedAtKey) as? Double,
              lastAt > 0,
              lastAt <= now + 60 else {
            return true
        }
        return max(0, now - lastAt) >= Double(relockMinutes * 60)
    }

    private static func recordUnlockedNow() {
        UserDefaults.standard.set(Date().timeIntervalSince1970, forKey: Self.lastUnlockedAtKey)
    }

    private static func clearUnlockedTimestamp() {
        UserDefaults.standard.removeObject(forKey: Self.lastUnlockedAtKey)
    }

    static func checkDeviceOwnerAuthSupport() -> Bool {
        let ctx = LAContext()
        var err: NSError?
        return ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &err)
    }

    static func checkHardwareBiometricSupport() -> Bool {
        let ctx = LAContext()
        var err: NSError?
        if ctx.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &err) {
            return true
        }
        // Biometry lockout still means hardware biometrics exist on this iPhone
        if let code = err?.code, code == LAError.biometryLockout.rawValue {
            return true
        }
        return false
    }

    func refreshSupportState() {
        biometricSupported = Self.checkHardwareBiometricSupport() || Self.checkDeviceOwnerAuthSupport()
    }

    func handleWillResignActive() {
        guard biometricEnabled else { return }
        // Do NOT cover with switcher blur if our own LAContext Face ID scan caused inactive transition
        if !isAuthenticating {
            showPrivacyBlurForSwitcher = true
        }
    }

    func handleDidEnterBackground() {
        guard biometricEnabled else { return }
        backgroundedAt = Date()
        showPrivacyBlurForSwitcher = true
    }

    func handleDidBecomeActive(hasConfiguredServer: Bool) {
        showPrivacyBlurForSwitcher = false
        refreshSupportState()

        if backgroundedAt != nil {
            backgroundedAt = nil
            if biometricEnabled && Self.isUnlockExpired(relockMinutes: relockMinutes) {
                isLocked = true
                lastErrorMessage = nil
                shouldAutoPromptOnActive = true
            }
        }

        guard hasConfiguredServer else {
            // Do not lock the first-run setup flow before a server is configured
            isLocked = false
            shouldAutoPromptOnActive = false
            return
        }
        if isLocked && biometricEnabled && shouldAutoPromptOnActive && !isAuthenticating {
            shouldAutoPromptOnActive = false
            Task {
                await unlock(allowPasscodeFallback: false)
            }
        }
    }

    func lockNow(hasConfiguredServer: Bool) {
        guard biometricEnabled else { return }
        Self.clearUnlockedTimestamp()
        lastErrorMessage = nil
        isLocked = true
        shouldAutoPromptOnActive = false
        if hasConfiguredServer {
            Task {
                try? await Task.sleep(nanoseconds: 250_000_000)
                await unlock(allowPasscodeFallback: false)
            }
        }
    }

    /// Directly invokes iOS LocalAuthentication -> Dynamic Island Face ID with ZERO WebAuthn bottom sheet.
    func unlock(allowPasscodeFallback: Bool) async {
        guard isLocked, !isAuthenticating else { return }
        isAuthenticating = true
        lastErrorMessage = nil
        showPrivacyBlurForSwitcher = false
        defer {
            isAuthenticating = false
        }

        let context = LAContext()
        context.localizedCancelTitle = "稍后"
        context.localizedFallbackTitle = "使用锁屏密码"

        var authError: NSError?
        let policy: LAPolicy
        if !allowPasscodeFallback && context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &authError) {
            policy = .deviceOwnerAuthenticationWithBiometrics
        } else if context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &authError) {
            policy = .deviceOwnerAuthentication
        } else {
            // Device has neither Face ID nor passcode configured; unlock gracefully so user isn't stranded
            isLocked = false
            return
        }

        do {
            let success = try await context.evaluatePolicy(
                policy,
                localizedReason: "通过灵动岛面容核验解锁 AgyLink"
            )
            if success {
                Self.recordUnlockedNow()
                isLocked = false
                lastErrorMessage = nil
            } else {
                lastErrorMessage = "面容未匹配，点击重试"
            }
        } catch let laErr as LAError {
            switch laErr.code {
            case .userCancel, .systemCancel, .appCancel:
                lastErrorMessage = nil
            case .userFallback:
                isAuthenticating = false
                await unlock(allowPasscodeFallback: true)
            case .biometryLockout:
                isAuthenticating = false
                await unlock(allowPasscodeFallback: true)
            default:
                lastErrorMessage = "面容未通过，可重试或使用手机锁屏密码"
            }
        } catch {
            lastErrorMessage = "面容核验未通过，请重试"
        }
    }

    func setBiometricEnabledFromBridge(_ nextEnabled: Bool) async -> (ok: Bool, enabled: Bool, error: String?) {
        refreshSupportState()
        if nextEnabled && !biometricSupported {
            return (false, false, "当前设备未启用系统面容 ID，请先在 iPhone 系统设置中开启")
        }
        if nextEnabled == biometricEnabled {
            return (true, biometricEnabled, nil)
        }

        let context = LAContext()
        context.localizedCancelTitle = "取消"
        var err: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &err) else {
            return (false, biometricEnabled, "无法调起系统面容或锁屏密码核验")
        }

        isAuthenticating = true
        defer { isAuthenticating = false }

        do {
            let reason = nextEnabled ? "核验面容以开启灵动岛无感锁屏" : "核验面容以关闭灵动岛无感锁屏"
            let ok = try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
            guard ok else {
                return (false, biometricEnabled, "身份核验未通过")
            }
            biometricEnabled = nextEnabled
            UserDefaults.standard.set(nextEnabled, forKey: Self.bioEnabledKey)
            if nextEnabled {
                Self.recordUnlockedNow()
            } else {
                Self.clearUnlockedTimestamp()
                isLocked = false
                lastErrorMessage = nil
            }
            return (true, biometricEnabled, nil)
        } catch {
            return (false, biometricEnabled, "已取消身份核验")
        }
    }

    func setRelockMinutesFromBridge(_ minutes: Int) -> Int {
        let clamped = max(0, min(minutes, 10_080))
        relockMinutes = clamped
        UserDefaults.standard.set(clamped, forKey: Self.relockMinutesKey)
        return clamped
    }
}
