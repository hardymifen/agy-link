import Combine
import Foundation

@MainActor
final class ServerConfigStore: ObservableObject {
    private static let storageKey = "agy_native_server_base_url_v1"

    struct NormalizedTarget: Equatable {
        let baseURL: URL
        let launchURL: URL
    }

    struct PendingDeepLinkConfirmation: Identifiable {
        let id = UUID()
        let target: NormalizedTarget
    }

    @Published private(set) var baseURL: URL?
    @Published var activeLaunchURL: URL?
    @Published var isPresentingSetup: Bool = false
    @Published var pendingDeepLink: PendingDeepLinkConfirmation?
    @Published var reloadToken: Int = 0

    init() {
        if let saved = UserDefaults.standard.string(forKey: Self.storageKey),
           let parsed = Self.normalizeInput(saved) {
            self.baseURL = parsed.baseURL
            self.activeLaunchURL = parsed.baseURL
        }
    }

    func apply(target: NormalizedTarget) {
        UserDefaults.standard.set(target.baseURL.absoluteString, forKey: Self.storageKey)
        self.baseURL = target.baseURL
        self.activeLaunchURL = target.launchURL
        self.isPresentingSetup = false
        self.reloadToken &+= 1
    }

    func triggerReload() {
        if activeLaunchURL == nil {
            activeLaunchURL = baseURL
        }
        reloadToken &+= 1
    }

    /// Handles `agylink://` deep links and `file://` share/open-in documents safely.
    /// If a different server origin is already configured, asks the user for explicit confirmation
    /// before switching servers so untrusted links cannot silently hijack the shell.
    func handleIncomingURL(_ url: URL) {
        guard let scheme = url.scheme?.lowercased() else { return }

        if scheme == "file" {
            handleIncomingFileURL(url)
            return
        }

        guard scheme == "agylink" else { return }
        let host = url.host?.lowercased() ?? ""
        let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)

        if host == "share" {
            var payload: [String: Any] = ["type": "shared"]
            if let text = comps?.queryItems?.first(where: { $0.name == "text" })?.value, !text.isEmpty {
                payload["text"] = text
            }
            if let sharedUrl = comps?.queryItems?.first(where: { $0.name == "url" })?.value, !sharedUrl.isEmpty {
                payload["url"] = sharedUrl
            }
            NativeNotificationManager.shared.enqueueOrDispatch(
                eventName: "agy:native-shared-payload",
                payload: payload
            )
            return
        }

        if host == "new" {
            let mode = comps?.queryItems?.first(where: { $0.name == "mode" })?.value ?? ""
            let shortcut = mode == "voice" ? "voice_task" : "new_chat"
            NativeNotificationManager.shared.enqueueOrDispatch(
                eventName: "agy:native-shortcut",
                payload: ["type": "shortcut", "shortcut": shortcut]
            )
            return
        }

        if host == "automations" {
            NativeNotificationManager.shared.enqueueOrDispatch(
                eventName: "agy:native-shortcut",
                payload: ["type": "shortcut", "shortcut": "automations"]
            )
            return
        }

        guard let comps else { return }
        let candidate = comps.queryItems?.first(where: { $0.name == "url" })?.value ?? ""
        guard let target = Self.normalizeInput(candidate) else { return }

        if let current = baseURL,
           Self.trustedOriginKey(for: current) != Self.trustedOriginKey(for: target.baseURL) {
            self.pendingDeepLink = PendingDeepLinkConfirmation(target: target)
        } else {
            apply(target: target)
        }
    }

    private func handleIncomingFileURL(_ fileURL: URL) {
        let accessed = fileURL.startAccessingSecurityScopedResource()
        defer {
            if accessed { fileURL.stopAccessingSecurityScopedResource() }
            if fileURL.path.contains("/Documents/Inbox/") {
                try? FileManager.default.removeItem(at: fileURL)
            }
        }
        let maxBytes = 8 * 1024 * 1024
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: fileURL.path),
              let size = attrs[.size] as? NSNumber,
              size.intValue > 0 else {
            return
        }
        if size.intValue > maxBytes {
            NativeNotificationManager.shared.enqueueOrDispatch(
                eventName: "agy:native-shared-payload",
                payload: [
                    "type": "shared",
                    "error": "分享文件超过 8 MB 手机上传上限，请在电脑端直接引用"
                ]
            )
            return
        }
        guard let data = try? Data(contentsOf: fileURL) else {
            return
        }
        let fileName = fileURL.lastPathComponent
        let ext = fileURL.pathExtension.lowercased()
        let mimeType: String
        switch ext {
        case "png": mimeType = "image/png"
        case "jpg", "jpeg": mimeType = "image/jpeg"
        case "webp": mimeType = "image/webp"
        case "pdf": mimeType = "application/pdf"
        case "txt", "md", "log", "json": mimeType = "text/plain"
        default: mimeType = "application/octet-stream"
        }
        NativeNotificationManager.shared.enqueueOrDispatch(
            eventName: "agy:native-shared-payload",
            payload: [
                "type": "shared",
                "fileName": fileName,
                "mimeType": mimeType,
                "dataBase64": data.base64EncodedString()
            ]
        )
    }

    static func normalizeInput(_ raw: String) -> NormalizedTarget? {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        // If user pasted a full sentence containing an http(s) URL, extract the URL token
        if let range = trimmed.range(of: #"https?://[^\s"'<>]+"#, options: .regularExpression) {
            trimmed = String(trimmed[range])
        } else if !trimmed.lowercased().hasPrefix("http://") && !trimmed.lowercased().hasPrefix("https://") {
            trimmed = "https://" + trimmed
        }

        guard var comps = URLComponents(string: trimmed),
              let scheme = comps.scheme?.lowercased(),
              (scheme == "https" || scheme == "http"),
              let host = comps.host,
              !host.isEmpty else {
            return nil
        }

        if scheme == "http" && !isLocalOrTailnetHost(host) {
            return nil
        }

        // Normalize path on base URL so relative PWA assets (./assets/...) resolve inside /agy/
        var cleanPath = comps.path
        if cleanPath.isEmpty {
            cleanPath = "/"
        } else if !cleanPath.hasSuffix("/") {
            let lastSeg = (cleanPath as NSString).lastPathComponent.lowercased()
            if !lastSeg.hasSuffix(".html") {
                cleanPath += "/"
            }
        }
        comps.path = cleanPath

        guard let launchURL = comps.url else { return nil }

        var baseComps = comps
        baseComps.query = nil
        baseComps.fragment = nil
        guard let baseURL = baseComps.url else { return nil }

        return NormalizedTarget(baseURL: baseURL, launchURL: launchURL)
    }

    static func trustedOriginKey(for url: URL) -> String? {
        guard let scheme = url.scheme?.lowercased(),
              let host = url.host?.lowercased(),
              !host.isEmpty else {
            return nil
        }
        let defaultPort = (scheme == "https") ? 443 : 80
        let port = url.port ?? defaultPort
        return "\(scheme)://\(host):\(port)"
    }

    private static func isLocalOrTailnetHost(_ rawHost: String) -> Bool {
        let h = rawHost.lowercased()
        if h == "localhost" || h == "127.0.0.1" || h == "::1" || h.hasSuffix(".local") {
            return true
        }
        let parts = h.split(separator: ".").compactMap { Int($0) }
        guard parts.count == 4 else { return false }
        if parts[0] == 10 || parts[0] == 127 { return true }
        if parts[0] == 192 && parts[1] == 168 { return true }
        if parts[0] == 172 && (16...31).contains(parts[1]) { return true }
        if parts[0] == 100 && (64...127).contains(parts[1]) { return true }
        return false
    }
}
