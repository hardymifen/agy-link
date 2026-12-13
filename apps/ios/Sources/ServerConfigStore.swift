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

    /// Handles `agylink://connect?url=...` deep links safely.
    /// If a different server origin is already configured, asks the user for explicit confirmation
    /// before switching servers so untrusted links cannot silently hijack the shell.
    func handleIncomingURL(_ url: URL) {
        guard let scheme = url.scheme?.lowercased(), scheme == "agylink" else { return }
        guard let comps = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return }
        let candidate = comps.queryItems?.first(where: { $0.name == "url" })?.value ?? ""
        guard let target = Self.normalizeInput(candidate) else { return }

        if let current = baseURL,
           Self.trustedOriginKey(for: current) != Self.trustedOriginKey(for: target.baseURL) {
            self.pendingDeepLink = PendingDeepLinkConfirmation(target: target)
        } else {
            apply(target: target)
        }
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
