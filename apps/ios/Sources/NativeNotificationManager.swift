import Foundation
import UIKit
import UserNotifications

@MainActor
final class NativeNotificationManager: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    static let shared = NativeNotificationManager()

    static let approvalCategoryId = "AGY_APPROVAL"
    static let doneCategoryId = "AGY_DONE"
    static let actionApproveOnce = "APPROVE_ONCE"
    static let actionDeny = "DENY"
    static let actionReplyText = "REPLY_TEXT"

    private var pendingEvents: [[String: Any]] = []
    private var eventListener: ((String, [String: Any]) -> Void)?
    private var webReady: Bool = false

    override private init() {
        super.init()
    }

    func configure() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self

        let approve = UNNotificationAction(
            identifier: Self.actionApproveOnce,
            title: "允许一次",
            options: [.authenticationRequired]
        )
        let deny = UNNotificationAction(
            identifier: Self.actionDeny,
            title: "拒绝",
            options: [.destructive, .authenticationRequired]
        )
        let reply = UNTextInputNotificationAction(
            identifier: Self.actionReplyText,
            title: "回复指令",
            options: [.authenticationRequired],
            textInputButtonTitle: "发送",
            textInputPlaceholder: "输入替代指令或回复…"
        )
        let approvalCategory = UNNotificationCategory(
            identifier: Self.approvalCategoryId,
            actions: [approve, reply, deny],
            intentIdentifiers: [],
            hiddenPreviewsBodyPlaceholder: "AgyLink 有新的任务动态（解锁后查看）",
            options: [.hiddenPreviewsShowTitle]
        )
        let doneCategory = UNNotificationCategory(
            identifier: Self.doneCategoryId,
            actions: [],
            intentIdentifiers: [],
            hiddenPreviewsBodyPlaceholder: "AgyLink 有新的任务动态（解锁后查看）",
            options: [.hiddenPreviewsShowTitle]
        )
        center.setNotificationCategories([approvalCategory, doneCategory])
    }

    func setEventListener(_ listener: @escaping (String, [String: Any]) -> Void) {
        self.eventListener = listener
    }

    func setWebReady(_ ready: Bool) {
        self.webReady = ready
    }

    func requeueEvent(_ payload: [String: Any]) {
        pendingEvents.insert(payload, at: 0)
        if pendingEvents.count > 20 {
            pendingEvents.removeLast(pendingEvents.count - 20)
        }
    }

    func enqueueOrDispatch(eventName: String, payload: [String: Any]) {
        if webReady, let listener = eventListener {
            listener(eventName, payload)
        } else {
            pendingEvents.append(payload)
            if pendingEvents.count > 20 {
                pendingEvents.removeFirst(pendingEvents.count - 20)
            }
        }
    }

    func drainPendingEvents() -> [[String: Any]] {
        let drained = pendingEvents
        pendingEvents.removeAll()
        return drained
    }

    func requestPermission() async -> Bool {
        let center = UNUserNotificationCenter.current()
        do {
            return try await center.requestAuthorization(options: [.alert, .sound, .badge])
        } catch {
            return false
        }
    }

    func setBadgeCount(_ count: Int) {
        let safe = max(0, min(999, count))
        if #available(iOS 16.0, *) {
            UNUserNotificationCenter.current().setBadgeCount(safe) { _ in }
        } else {
            UIApplication.shared.applicationIconBadgeNumber = safe
        }
    }

    func postNotification(
        title: String,
        body: String,
        category: String,
        sessionId: String?,
        deviceId: String?,
        requestId: String?
    ) {
        let content = UNMutableNotificationContent()
        content.title = title.isEmpty ? "AgyLink" : title
        content.body = body
        content.sound = .default
        content.categoryIdentifier = category == Self.approvalCategoryId
            ? Self.approvalCategoryId
            : Self.doneCategoryId
        var userInfo: [String: Any] = [:]
        if let sessionId, !sessionId.isEmpty { userInfo["sessionId"] = sessionId }
        if let deviceId, !deviceId.isEmpty { userInfo["deviceId"] = deviceId }
        if let requestId, !requestId.isEmpty { userInfo["requestId"] = requestId }
        content.userInfo = userInfo

        let id = requestId?.isEmpty == false ? "agy-\(requestId!)" : "agy-\(UUID().uuidString)"
        let req = UNNotificationRequest(identifier: id, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(req) { _ in }
    }

    // MARK: - UNUserNotificationCenterDelegate

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .sound, .badge])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let userInfo = response.notification.request.content.userInfo
        let sessionId = userInfo["sessionId"] as? String
        let deviceId = userInfo["deviceId"] as? String
        let requestId = userInfo["requestId"] as? String
        let actionId = response.actionIdentifier
        let replyText = (response as? UNTextInputNotificationResponse)?.userText

        let mappedAction: String
        switch actionId {
        case Self.actionApproveOnce:
            mappedAction = "APPROVE_ONCE"
        case Self.actionDeny:
            mappedAction = "DENY"
        case Self.actionReplyText:
            mappedAction = "REPLY_TEXT"
        default:
            mappedAction = "OPEN"
        }

        Task { @MainActor in
            var payload: [String: Any] = [
                "type": "notification_action",
                "action": mappedAction
            ]
            if let sessionId { payload["sessionId"] = sessionId }
            if let deviceId { payload["deviceId"] = deviceId }
            if let requestId { payload["requestId"] = requestId }
            if let replyText, !replyText.isEmpty { payload["replyText"] = replyText }
            NativeNotificationManager.shared.enqueueOrDispatch(
                eventName: "agy:native-notification-action",
                payload: payload
            )
            completionHandler()
        }
    }
}
