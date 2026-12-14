import Foundation
import ImageIO
import UniformTypeIdentifiers
import UserNotifications

final class NotificationService: UNNotificationServiceExtension {
  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    guard let body = request.content.userInfo["body"] as? [String: Any],
      body["kind"] as? String == "completed",
      let encoded = body["image"] as? String,
      let data = Self.thumbnail(encoded),
      let content = request.content.mutableCopy() as? UNMutableNotificationContent
    else {
      contentHandler(request.content)
      return
    }

    let file = FileManager.default.temporaryDirectory
      .appendingPathComponent(UUID().uuidString).appendingPathExtension("jpg")
    do {
      try data.write(to: file, options: [.atomic, .completeFileProtection])
      content.attachments = [try UNNotificationAttachment(identifier: "preview", url: file)]
      contentHandler(content)
    } catch {
      try? FileManager.default.removeItem(at: file)
      contentHandler(request.content)
    }
  }

  private static func thumbnail(_ encoded: String) -> Data? {
    guard encoded.utf8.count <= 1800, let data = Data(base64Encoded: encoded),
      let source = CGImageSourceCreateWithData(data as CFData, nil),
      CGImageSourceGetType(source) as String? == UTType.jpeg.identifier,
      CGImageSourceGetCount(source) == 1,
      let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = properties[kCGImagePropertyPixelWidth] as? Int, (1...112).contains(width),
      let height = properties[kCGImagePropertyPixelHeight] as? Int, (1...112).contains(height),
      CGImageSourceCreateImageAtIndex(source, 0, nil) != nil,
      CGImageSourceGetStatusAtIndex(source, 0) == .statusComplete
    else { return nil }
    return data
  }
}
