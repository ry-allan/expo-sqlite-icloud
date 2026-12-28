import CloudKit
import ExpoModulesCore

extension Notification.Name {
  static let iCloudChanged = Notification.Name("ExpoSqliteIcloud.changed")
}

/// Hears of what other devices sent. iOS wakes the app for it without asking anybody, as nothing is shown.
public final class ICloudAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  nonisolated static let subscription = "expo-sqlite-icloud."
  /// Tells iOS that the app may sleep again. Only used on the main thread.
  private static var waiting: [UUID: (UIBackgroundFetchResult) -> Void] = [:]

  public func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
    application.registerForRemoteNotifications()
    return true
  }

  public func application(
    _ application: UIApplication, didReceiveRemoteNotification userInfo: [AnyHashable: Any],
    fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    guard CKNotification(fromRemoteNotificationDictionary: userInfo)?.subscriptionID?.hasPrefix(Self.subscription) == true else {
      return completionHandler(.noData)
    }
    let push = UUID()
    Self.waiting[push] = completionHandler
    NotificationCenter.default.post(name: .iCloudChanged, object: nil)
    // iOS gives 30 seconds, and trusts an app less that never answers.
    DispatchQueue.main.asyncAfter(deadline: .now() + 25) { Self.waiting.removeValue(forKey: push)?(.failed) }
  }

  static func finish(_ outcome: UIBackgroundFetchResult) {
    let done = waiting
    waiting = [:]
    done.values.forEach { $0(outcome) }
  }
}
