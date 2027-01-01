import SwiftUI
import UIKit

@MainActor
final class AgyLinkSceneDelegate: NSObject, UIWindowSceneDelegate {
    func windowScene(
        _ windowScene: UIWindowScene,
        performActionFor shortcutItem: UIApplicationShortcutItem,
        completionHandler: @escaping (Bool) -> Void
    ) {
        AgyLinkAppDelegate.handleShortcutItem(shortcutItem)
        completionHandler(true)
    }
}

final class AgyLinkAppDelegate: NSObject, UIApplicationDelegate {
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        Task { @MainActor in
            NativeNotificationManager.shared.configure()
            if let shortcut = launchOptions?[.shortcutItem] as? UIApplicationShortcutItem {
                Self.handleShortcutItem(shortcut)
            }
        }
        return true
    }

    func application(
        _ application: UIApplication,
        configurationForConnecting connectingSceneSession: UISceneSession,
        options: UIScene.ConnectionOptions
    ) -> UISceneConfiguration {
        if let shortcut = options.shortcutItem {
            Task { @MainActor in
                Self.handleShortcutItem(shortcut)
            }
        }
        let cfg = UISceneConfiguration(name: nil, sessionRole: connectingSceneSession.role)
        cfg.delegateClass = AgyLinkSceneDelegate.self
        return cfg
    }

    @MainActor
    static func handleShortcutItem(_ item: UIApplicationShortcutItem) {
        let mapped: String
        switch item.type {
        case "com.agylink.shortcut.voice_task":
            mapped = "voice_task"
        case "com.agylink.shortcut.automations":
            mapped = "automations"
        default:
            mapped = "new_chat"
        }
        NativeNotificationManager.shared.enqueueOrDispatch(
            eventName: "agy:native-shortcut",
            payload: ["type": "shortcut", "shortcut": mapped]
        )
    }
}

@main
struct AgyLinkApp: App {
    @UIApplicationDelegateAdaptor(AgyLinkAppDelegate.self) private var appDelegate
    @StateObject private var configStore = ServerConfigStore()
    @StateObject private var lockManager = NativeLockManager()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            ZStack {
                if let baseURL = configStore.baseURL {
                    WebContainerRepresentable(
                        baseURL: baseURL,
                        launchURL: configStore.activeLaunchURL ?? baseURL,
                        reloadToken: configStore.reloadToken,
                        lockManager: lockManager,
                        onOpenServerSetup: {
                            configStore.isPresentingSetup = true
                        }
                    )
                    .ignoresSafeArea()
                } else {
                    FirstRunSetupView(configStore: configStore, allowCancel: false)
                }

                // Native Dynamic Island Face ID Lock Shield (zero WebAuthn bottom sheet!)
                if configStore.baseURL != nil && (lockManager.isLocked || lockManager.showPrivacyBlurForSwitcher) {
                    NativeLockShieldView(
                        lockManager: lockManager,
                        isSwitcherOnly: !lockManager.isLocked && lockManager.showPrivacyBlurForSwitcher
                    )
                    .transition(.opacity.animation(.easeOut(duration: 0.18)))
                    .zIndex(20)
                }
            }
            .sheet(isPresented: $configStore.isPresentingSetup) {
                FirstRunSetupView(configStore: configStore, allowCancel: true)
            }
            .alert(item: $configStore.pendingDeepLink) { pending in
                Alert(
                    title: Text("切换服务器地址？"),
                    message: Text("是否将 AgyLink 连接地址切换至：\n\(pending.target.baseURL.absoluteString)"),
                    primaryButton: .default(Text("确认切换")) {
                        configStore.apply(target: pending.target)
                    },
                    secondaryButton: .cancel(Text("取消"))
                )
            }
            .onOpenURL { url in
                configStore.handleIncomingURL(url)
            }
            .onChange(of: scenePhase) { newPhase in
                switch newPhase {
                case .active:
                    lockManager.handleDidBecomeActive(hasConfiguredServer: configStore.baseURL != nil)
                case .inactive:
                    lockManager.handleWillResignActive()
                case .background:
                    lockManager.handleDidEnterBackground()
                @unknown default:
                    break
                }
            }
            .onAppear {
                lockManager.handleDidBecomeActive(hasConfiguredServer: configStore.baseURL != nil)
            }
        }
    }
}

private struct NativeLockShieldView: View {
    @ObservedObject var lockManager: NativeLockManager
    let isSwitcherOnly: Bool

    var body: some View {
        ZStack {
            Color(UIColor { trait in
                trait.userInterfaceStyle == .dark
                    ? UIColor(red: 0.043, green: 0.055, blue: 0.078, alpha: 1)
                    : .white
            })
            .ignoresSafeArea()

            VStack(spacing: 18) {
                Button {
                    guard !isSwitcherOnly else { return }
                    Task {
                        await lockManager.unlock(allowPasscodeFallback: false)
                    }
                } label: {
                    ZStack {
                        RoundedRectangle(cornerRadius: 20, style: .continuous)
                            .fill(Color.primary.opacity(0.06))
                            .frame(width: 72, height: 72)
                        Image(systemName: "faceid")
                            .font(.system(size: 34, weight: .regular))
                            .foregroundStyle(Color(red: 0.145, green: 0.388, blue: 0.922))
                    }
                }
                .disabled(lockManager.isAuthenticating || isSwitcherOnly)

                if !isSwitcherOnly {
                    VStack(spacing: 6) {
                        Text(lockManager.isAuthenticating ? "正在灵动岛面容识别…" : "AgyLink 已锁定")
                            .font(.system(size: 20, weight: .semibold))
                            .foregroundStyle(.primary)

                        Text(
                            lockManager.lastErrorMessage ??
                            (lockManager.isAuthenticating ? "注视屏幕即可直接进入" : "点击下方按钮立即刷脸进入")
                        )
                        .font(.system(size: 13.5))
                        .foregroundStyle(lockManager.lastErrorMessage != nil ? Color.red : Color.secondary)
                        .multilineTextAlignment(.center)
                    }

                    if !lockManager.isAuthenticating {
                        VStack(spacing: 12) {
                            Button {
                                Task {
                                    await lockManager.unlock(allowPasscodeFallback: false)
                                }
                            } label: {
                                Text("立即刷脸进入")
                                    .font(.system(size: 16, weight: .semibold))
                                    .frame(width: 240, height: 48)
                                    .background(Color(red: 0.145, green: 0.388, blue: 0.922))
                                    .foregroundStyle(.white)
                                    .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                            }

                            Button {
                                Task {
                                    await lockManager.unlock(allowPasscodeFallback: true)
                                }
                            } label: {
                                Text("改用手机锁屏密码")
                                    .font(.system(size: 13.5, weight: .medium))
                                    .foregroundStyle(Color(red: 0.145, green: 0.388, blue: 0.922))
                            }
                        }
                        .padding(.top, 8)
                    }
                }
            }
            .padding(.horizontal, 28)
        }
    }
}
