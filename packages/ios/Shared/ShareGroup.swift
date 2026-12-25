import Foundation

/// The storage the app and its share extension have in common.
enum ShareGroup {
  /// AltStore signs with its user's own account, so it renames each group to `<group>.<team>` and lists the new names in
  /// Info.plist as `ALTAppGroups` (ResignAppOperation.swift in its source).
  static func name(in info: [String: Any]) -> String {
    let group = info["HareAppGroup"] as! String
    return (info["ALTAppGroups"] as? [String])?.first { $0.hasPrefix("\(group).") } ?? group
  }

  static let name = name(in: Bundle.main.infoDictionary!)

  static let inbox = ShareInbox(group: name)
}

// MARK: Telling the app

extension ShareGroup {
  private static var arrival: CFString { "\(name).share" as CFString }

  /// The app looks into the inbox when it comes to the front. This is for a share made while it is in front: from its own
  /// web view for other sites, or next to another app on an iPad.
  static func tellTheApp() {
    CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(), CFNotificationName(arrival), nil, nil, true)
  }

  /// Posted in this process when the extension has saved something.
  static let arrived = Notification.Name("ShareArrived")

  static func listen() {
    // Between processes there are only names, and the C function below can hold no reference.
    CFNotificationCenterAddObserver(
      CFNotificationCenterGetDarwinNotifyCenter(), nil,
      { _, _, _, _, _ in NotificationCenter.default.post(name: ShareGroup.arrived, object: nil) },
      arrival, nil, .deliverImmediately)
  }
}
