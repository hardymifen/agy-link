import SwiftUI
import UIKit
import WebKit

private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var delegate: WKScriptMessageHandler?
    init(delegate: WKScriptMessageHandler) {
        self.delegate = delegate
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        delegate?.userContentController(userContentController, didReceive: message)
    }
}

struct WebContainerRepresentable: UIViewControllerRepresentable {
    let baseURL: URL
    let launchURL: URL
    let reloadToken: Int
    @ObservedObject var lockManager: NativeLockManager
    let onOpenServerSetup: () -> Void

    func makeUIViewController(context: Context) -> WebContainerViewController {
        let vc = WebContainerViewController(
            baseURL: baseURL,
            launchURL: launchURL,
            lockManager: lockManager,
            onOpenServerSetup: onOpenServerSetup
        )
        return vc
    }

    func updateUIViewController(_ vc: WebContainerViewController, context: Context) {
        vc.syncConfiguration(baseURL: baseURL, launchURL: launchURL, reloadToken: reloadToken)
        vc.pushNativeStateToWeb()
    }

    static func dismantleUIViewController(_ uiViewController: WebContainerViewController, coordinator: ()) {
        uiViewController.teardownScriptHandlers()
    }
}

@MainActor
final class WebContainerViewController: UIViewController, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
    private static let handlerName = "agyNative"

    private var baseURL: URL
    private var launchURL: URL
    private var lastReloadToken: Int = -1
    private let lockManager: NativeLockManager
    private let onOpenServerSetup: () -> Void

    private var webView: WKWebView!
    private var statusBarIsDarkContent: Bool = true
    private var errorContainer: UIView?
    private var errorLabel: UILabel?

    init(
        baseURL: URL,
        launchURL: URL,
        lockManager: NativeLockManager,
        onOpenServerSetup: @escaping () -> Void
    ) {
        self.baseURL = baseURL
        self.launchURL = launchURL
        self.lockManager = lockManager
        self.onOpenServerSetup = onOpenServerSetup
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func teardownScriptHandlers() {
        NativeNotificationManager.shared.setWebReady(false)
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: Self.handlerName)
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        statusBarIsDarkContent ? .darkContent : .lightContent
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        let initialTraitDark = traitCollection.userInterfaceStyle == .dark
        let initialBg = initialTraitDark
            ? UIColor(red: 0.043, green: 0.055, blue: 0.078, alpha: 1)
            : .white
        statusBarIsDarkContent = !initialTraitDark
        view.backgroundColor = initialBg

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        config.defaultWebpagePreferences.allowsContentJavaScript = true
        config.applicationNameForUserAgent = "AgyLinkNativeIOS/1.0"

        let ucc = WKUserContentController()
        ucc.add(WeakScriptMessageHandler(delegate: self), name: Self.handlerName)
        config.userContentController = ucc

        let wv = WKWebView(frame: .zero, configuration: config)
        wv.translatesAutoresizingMaskIntoConstraints = false
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.isOpaque = false
        wv.backgroundColor = initialBg
        wv.underPageBackgroundColor = initialBg
        wv.scrollView.backgroundColor = initialBg
        wv.scrollView.bounces = false
        wv.scrollView.alwaysBounceVertical = false
        wv.scrollView.alwaysBounceHorizontal = false
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.allowsBackForwardNavigationGestures = false
        if #available(iOS 16.4, *) {
            wv.isInspectable = false
        }

        view.addSubview(wv)
        NSLayoutConstraint.activate([
            wv.topAnchor.constraint(equalTo: view.topAnchor),
            wv.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            wv.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            wv.trailingAnchor.constraint(equalTo: view.trailingAnchor)
        ])
        self.webView = wv

        setupErrorOverlay()
        installBootstrapUserScript()
        NativeNotificationManager.shared.setEventListener { [weak self] eventName, payload in
            self?.dispatchNativeEvent(eventName: eventName, payload: payload)
        }
        loadTargetURL(launchURL)
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        // Preserve hardware Dynamic Island & Home Indicator safe-area insets for CSS env(safe-area-inset-*)
        // even when hosted full-bleed inside SwiftUI's .ignoresSafeArea().
        guard let winInsets = view.window?.safeAreaInsets else { return }
        let inheritedTop = view.safeAreaInsets.top - additionalSafeAreaInsets.top
        let inheritedBottom = view.safeAreaInsets.bottom - additionalSafeAreaInsets.bottom
        let neededTop = max(0, winInsets.top - inheritedTop)
        let neededBottom = max(0, winInsets.bottom - inheritedBottom)
        if abs(additionalSafeAreaInsets.top - neededTop) > 0.5 ||
            abs(additionalSafeAreaInsets.bottom - neededBottom) > 0.5 {
            additionalSafeAreaInsets = UIEdgeInsets(
                top: neededTop,
                left: 0,
                bottom: neededBottom,
                right: 0
            )
        }
    }

    func syncConfiguration(baseURL: URL, launchURL: URL, reloadToken: Int) {
        let baseChanged = baseURL != self.baseURL
        let tokenChanged = lastReloadToken != -1 && reloadToken != lastReloadToken
        self.baseURL = baseURL
        self.launchURL = launchURL
        self.lastReloadToken = reloadToken
        installBootstrapUserScript()
        if baseChanged || tokenChanged {
            loadTargetURL(launchURL)
        }
    }

    private func installBootstrapUserScript() {
        guard let wv = webView else { return }
        let ucc = wv.configuration.userContentController
        ucc.removeAllUserScripts()

        let trustedKey = ServerConfigStore.trustedOriginKey(for: baseURL) ?? ""
        let supported = lockManager.biometricSupported ? "true" : "false"
        let enabled = lockManager.biometricEnabled ? "true" : "false"
        let relock = lockManager.relockMinutes

        let js = """
        (function() {
          try {
            var loc = window.location;
            var port = loc.port ? parseInt(loc.port, 10) : (loc.protocol === 'https:' ? 443 : 80);
            var key = loc.protocol.toLowerCase() + '//' + loc.hostname.toLowerCase() + ':' + port;
            if (key !== \(Self.jsStringLiteral(trustedKey))) return;
            window.__AGY_NATIVE_IOS__ = {
              version: "2.0",
              biometricSupported: \(supported),
              biometricEnabled: \(enabled),
              relockMinutes: \(relock),
              supportsNativeNotifications: true,
              supportsShareIntake: true,
              supportsQuickActions: true
            };
          } catch (e) {}
        })();
        """
        ucc.addUserScript(WKUserScript(source: js, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    func pushNativeStateToWeb() {
        guard let wv = webView else { return }
        installBootstrapUserScript()
        guard isCurrentWebViewOnTrustedOrigin() else { return }
        let supported = lockManager.biometricSupported ? "true" : "false"
        let enabled = lockManager.biometricEnabled ? "true" : "false"
        let relock = lockManager.relockMinutes
        let js = """
        (function() {
          if (!window.__AGY_NATIVE_IOS__) return;
          window.__AGY_NATIVE_IOS__.biometricSupported = \(supported);
          window.__AGY_NATIVE_IOS__.biometricEnabled = \(enabled);
          window.__AGY_NATIVE_IOS__.relockMinutes = \(relock);
          window.dispatchEvent(new CustomEvent('agy:native-state'));
        })();
        """
        wv.evaluateJavaScript(js, completionHandler: nil)
    }

    private func loadTargetURL(_ url: URL) {
        NativeNotificationManager.shared.setWebReady(false)
        errorContainer?.isHidden = true
        var req = URLRequest(url: url)
        req.cachePolicy = .useProtocolCachePolicy
        req.timeoutInterval = 20
        webView?.load(req)
    }

    private func isTrustedSecurityOrigin(_ origin: WKSecurityOrigin) -> Bool {
        guard let expected = ServerConfigStore.trustedOriginKey(for: baseURL) else { return false }
        let scheme = origin.protocol.lowercased()
        let host = origin.host.lowercased()
        guard !scheme.isEmpty, !host.isEmpty else { return false }
        let defaultPort = (scheme == "https") ? 443 : 80
        let port = origin.port > 0 ? origin.port : defaultPort
        return "\(scheme)://\(host):\(port)" == expected
    }

    private func isCurrentWebViewOnTrustedOrigin() -> Bool {
        guard let current = webView?.url,
              let curKey = ServerConfigStore.trustedOriginKey(for: current),
              let expKey = ServerConfigStore.trustedOriginKey(for: baseURL) else {
            return false
        }
        return curKey == expKey
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == Self.handlerName,
              message.frameInfo.isMainFrame,
              isTrustedSecurityOrigin(message.frameInfo.securityOrigin),
              let dict = message.body as? [String: Any],
              let action = dict["action"] as? String else {
            return
        }
        let reqId = dict["reqId"] as? String

        switch action {
        case "setTopColor":
            if let hex = dict["hex"] as? String, let color = Self.color(fromHex: hex) {
                applyTopSurfaceColor(color)
            }
        case "openServerSettings":
            onOpenServerSetup()
        case "lockNow":
            lockManager.lockNow(hasConfiguredServer: true)
        case "setRelockMinutes":
            let mins = (dict["relockMinutes"] as? Int) ?? (dict["relockMinutes"] as? NSNumber)?.intValue ?? 5
            let updated = lockManager.setRelockMinutesFromBridge(mins)
            pushNativeStateToWeb()
            resolveBridgeCall(reqId: reqId, payload: [
                "ok": true,
                "relockMinutes": updated
            ])
        case "setBiometricEnabled":
            let enabled = (dict["enabled"] as? Bool) ?? true
            Task { @MainActor in
                let result = await lockManager.setBiometricEnabledFromBridge(enabled)
                pushNativeStateToWeb()
                var payload: [String: Any] = [
                    "ok": result.ok,
                    "biometricEnabled": result.enabled,
                    "biometricSupported": lockManager.biometricSupported
                ]
                if let err = result.error {
                    payload["error"] = err
                }
                resolveBridgeCall(reqId: reqId, payload: payload)
            }
        case "setBadgeCount":
            let count = (dict["count"] as? Int) ?? (dict["count"] as? NSNumber)?.intValue ?? 0
            NativeNotificationManager.shared.setBadgeCount(count)
            resolveBridgeCall(reqId: reqId, payload: ["ok": true, "count": count])
        case "requestNativeNotificationPermission":
            Task { @MainActor in
                let granted = await NativeNotificationManager.shared.requestPermission()
                resolveBridgeCall(reqId: reqId, payload: ["ok": true, "granted": granted])
            }
        case "postNativeNotification":
            let title = (dict["title"] as? String) ?? "AgyLink"
            let body = (dict["body"] as? String) ?? ""
            let category = (dict["category"] as? String) ?? NativeNotificationManager.doneCategoryId
            NativeNotificationManager.shared.postNotification(
                title: title,
                body: body,
                category: category,
                sessionId: dict["sessionId"] as? String,
                deviceId: dict["deviceId"] as? String,
                requestId: dict["requestId"] as? String
            )
            resolveBridgeCall(reqId: reqId, payload: ["ok": true])
        case "consumePendingNativeEvents":
            NativeNotificationManager.shared.setWebReady(true)
            let events = NativeNotificationManager.shared.drainPendingEvents()
            resolveBridgeCall(reqId: reqId, payload: ["ok": true, "events": events])
        default:
            if let reqId {
                resolveBridgeCall(reqId: reqId, payload: ["ok": false, "error": "Unsupported action"])
            }
        }
    }

    private func dispatchNativeEvent(eventName: String, payload: [String: Any]) {
        guard isCurrentWebViewOnTrustedOrigin(),
              let data = try? JSONSerialization.data(withJSONObject: payload),
              let jsonStr = String(data: data, encoding: .utf8) else {
            NativeNotificationManager.shared.requeueEvent(payload)
            return
        }
        let js = "window.dispatchEvent(new CustomEvent(\(Self.jsStringLiteral(eventName)), { detail: \(jsonStr) }));"
        webView?.evaluateJavaScript(js) { _, error in
            if error != nil {
                Task { @MainActor in
                    NativeNotificationManager.shared.requeueEvent(payload)
                }
            }
        }
    }

    private func resolveBridgeCall(reqId: String?, payload: [String: Any]) {
        guard let reqId,
              isCurrentWebViewOnTrustedOrigin(),
              let jsonData = try? JSONSerialization.data(withJSONObject: payload),
              let jsonStr = String(data: jsonData, encoding: .utf8) else {
            return
        }
        let js = "window.__agyNativeResolve && window.__agyNativeResolve(\(Self.jsStringLiteral(reqId)), \(jsonStr));"
        webView?.evaluateJavaScript(js, completionHandler: nil)
    }

    private func applyTopSurfaceColor(_ color: UIColor) {
        view.backgroundColor = color
        webView?.backgroundColor = color
        webView?.underPageBackgroundColor = color
        webView?.scrollView.backgroundColor = color

        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        color.getRed(&r, green: &g, blue: &b, alpha: &a)
        let luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
        let wantDarkIcons = luminance > 0.5
        if wantDarkIcons != statusBarIsDarkContent {
            statusBarIsDarkContent = wantDarkIcons
            setNeedsStatusBarAppearanceUpdate()
        }
    }

    // MARK: - WKNavigationDelegate & WKUIDelegate

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.allow)
            return
        }
        if let scheme = url.scheme?.lowercased(), scheme != "https" && scheme != "http" && scheme != "about" && scheme != "blob" && scheme != "data" {
            UIApplication.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        // Keep external origin clicks opening cleanly in Safari instead of navigating away from AgyLink
        if navigationAction.targetFrame?.isMainFrame == true,
           navigationAction.navigationType == .linkActivated,
           let targetKey = ServerConfigStore.trustedOriginKey(for: url),
           let trustedKey = ServerConfigStore.trustedOriginKey(for: baseURL),
           targetKey != trustedKey {
            UIApplication.shared.open(url)
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if let url = navigationAction.request.url {
            UIApplication.shared.open(url)
        }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        if isTrustedSecurityOrigin(origin) {
            decisionHandler(.grant)
        } else {
            decisionHandler(.prompt)
        }
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptAlertPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping () -> Void
    ) {
        guard isTrustedSecurityOrigin(frame.securityOrigin) else {
            completionHandler()
            return
        }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "好", style: .default) { _ in completionHandler() })
        present(alert, animated: true)
    }

    func webView(
        _ webView: WKWebView,
        runJavaScriptConfirmPanelWithMessage message: String,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping (Bool) -> Void
    ) {
        guard isTrustedSecurityOrigin(frame.securityOrigin) else {
            completionHandler(false)
            return
        }
        let alert = UIAlertController(title: nil, message: message, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: "确定", style: .default) { _ in completionHandler(true) })
        present(alert, animated: true)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        errorContainer?.isHidden = true
        pushNativeStateToWeb()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
            return
        }
        showConnectionError(error.localizedDescription)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        NativeNotificationManager.shared.setWebReady(false)
        errorContainer?.isHidden = true
        installBootstrapUserScript()
        if let currentURL = webView.url, currentURL.absoluteString != "about:blank" {
            webView.reload()
        } else {
            loadTargetURL(baseURL)
        }
    }

    // MARK: - Native Offline / Unreachable Recovery Overlay

    private func setupErrorOverlay() {
        let container = UIView()
        container.translatesAutoresizingMaskIntoConstraints = false
        container.isHidden = true
        container.backgroundColor = UIColor.systemGroupedBackground

        let card = UIStackView()
        card.axis = .vertical
        card.spacing = 14
        card.alignment = .center
        card.translatesAutoresizingMaskIntoConstraints = false

        let titleLabel = UILabel()
        titleLabel.text = "暂时无法连接服务器"
        titleLabel.font = .systemFont(ofSize: 19, weight: .bold)
        titleLabel.textColor = .label

        let descLabel = UILabel()
        descLabel.numberOfLines = 3
        descLabel.textAlignment = .center
        descLabel.font = .systemFont(ofSize: 14)
        descLabel.textColor = .secondaryLabel
        self.errorLabel = descLabel

        var retryCfg = UIButton.Configuration.filled()
        retryCfg.title = "立即重试"
        retryCfg.cornerStyle = .capsule
        retryCfg.baseBackgroundColor = UIColor(red: 0.145, green: 0.388, blue: 0.922, alpha: 1)
        let retryBtn = UIButton(configuration: retryCfg, primaryAction: UIAction { [weak self] _ in
            guard let self else { return }
            self.loadTargetURL(self.baseURL)
        })

        var switchCfg = UIButton.Configuration.plain()
        switchCfg.title = "更换连接服务器地址"
        let switchBtn = UIButton(configuration: switchCfg, primaryAction: UIAction { [weak self] _ in
            self?.onOpenServerSetup()
        })

        card.addArrangedSubview(titleLabel)
        card.addArrangedSubview(descLabel)
        card.addArrangedSubview(retryBtn)
        card.addArrangedSubview(switchBtn)

        container.addSubview(card)
        view.addSubview(container)

        NSLayoutConstraint.activate([
            container.topAnchor.constraint(equalTo: view.topAnchor),
            container.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            container.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            container.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            card.centerYAnchor.constraint(equalTo: container.centerYAnchor),
            card.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 32),
            card.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -32)
        ])
        self.errorContainer = container
    }

    private func showConnectionError(_ detail: String) {
        errorLabel?.text = "\(detail)\n（\(baseURL.absoluteString)）"
        errorContainer?.isHidden = false
    }

    // MARK: - Helpers

    private static func color(fromHex raw: String) -> UIColor? {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.count == 6, let val = UInt64(s, radix: 16) else { return nil }
        let r = CGFloat((val >> 16) & 0xff) / 255.0
        let g = CGFloat((val >> 8) & 0xff) / 255.0
        let b = CGFloat(val & 0xff) / 255.0
        return UIColor(red: r, green: g, blue: b, alpha: 1.0)
    }

    private static func jsStringLiteral(_ s: String) -> String {
        if let data = try? JSONSerialization.data(withJSONObject: [s]),
           let arrStr = String(data: data, encoding: .utf8),
           arrStr.count >= 2 {
            return String(arrStr.dropFirst().dropLast())
        }
        return "\"\""
    }
}
