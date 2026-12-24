import ExpoModulesCore
import UIKit
import UserNotifications

/// Removes a thread's delivered alerts when its host reports the thread was read elsewhere.
public final class T3ThreadAlertClearSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didReceiveRemoteNotification userInfo: [AnyHashable: Any],
    fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
  ) {
    guard let body = userInfo["body"] as? [String: Any],
      body["kind"] as? String == "clear",
      let environment = body["environmentId"] as? String,
      let thread = body["threadId"] as? String,
      let clearedAt = Self.time(body)
    else {
      completionHandler(.noData)
      return
    }

    let center = UNUserNotificationCenter.current()
    center.getDeliveredNotifications { delivered in
      let read = delivered.compactMap { notification -> String? in
        let request = notification.request
        // An alert newer than the read must survive a late push.
        guard let alert = request.content.userInfo["body"] as? [String: Any],
          alert["environmentId"] as? String == environment,
          alert["threadId"] as? String == thread,
          let postedAt = Self.time(alert), postedAt <= clearedAt
        else { return nil }
        return request.identifier
      }
      center.removeDeliveredNotifications(withIdentifiers: read)
      completionHandler(read.isEmpty ? .noData : .newData)
    }
  }

  private static func time(_ body: [String: Any]) -> Int64? {
    (body["at"] as? String).flatMap(Int64.init)
  }
}
