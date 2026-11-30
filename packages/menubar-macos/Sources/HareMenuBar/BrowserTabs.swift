import AppKit
import HareMenuCore

/// 切到已经开着的 Dashboard 标签页（见 HareMenuCore/BrowserTabScript.swift）。
enum BrowserTabs {
  enum Outcome: Equatable {
    case focused(SupportedBrowser)
    case notFound
  }

  /// 在正在运行的浏览器里找 Dashboard 标签页（默认浏览器先找）。没开着的浏览器不碰：AppleScript 会把它拉起来。
  /// 某个浏览器不让控制（没给自动化权限，-1743）或脚本出错：记日志、接着找下一个，最后都没有就算没找到。
  @MainActor
  static func focusDashboard(prefix: String, fragment: String?, sampleURL: URL, log: (String) -> Void) -> Outcome {
    let defaultId = NSWorkspace.shared.urlForApplication(toOpen: sampleURL).flatMap { Bundle(url: $0)?.bundleIdentifier }
    for browser in SupportedBrowser.searchOrder(defaultBundleId: defaultId)
    where !NSRunningApplication.runningApplications(withBundleIdentifier: browser.rawValue).isEmpty {
      guard let script = NSAppleScript(source: BrowserTabScript.source(for: browser, prefix: prefix, fragment: fragment)) else {
        log("\(browser.displayName) 脚本编译失败")
        continue
      }
      var error: NSDictionary?
      let result = script.executeAndReturnError(&error)
      if let error {
        let code = error[NSAppleScript.errorNumber] as? Int ?? 0
        if code == -1743 {
          log("没有控制 \(browser.displayName) 的权限：系统设置 → 隐私与安全性 → 自动化 → HareMenuBar 里勾上 \(browser.displayName)")
        } else {
          log("切到 \(browser.displayName) 的 Dashboard 标签页失败（\(code)）：\(error[NSAppleScript.errorMessage] ?? "")")
        }
        continue
      }
      if result.stringValue == BrowserTabScript.focused { return .focused(browser) }
    }
    return .notFound
  }

  /// 改 hash 之后多久回头检查页面接没接住：已开着、连着的页面里会话列表就在手边，接住只要几十毫秒
  static let handoffCheckDelay: TimeInterval = 3

  /// 页面没接住 `#open=…`（部署前打开的旧页面）就带深链接重新载入那个标签页。返回是否重新载入了。
  @MainActor
  @discardableResult
  static func reloadIfUnhandled(browser: SupportedBrowser, prefix: String, fragment: String, log: (String) -> Void) -> Bool {
    guard let script = NSAppleScript(source: BrowserTabScript.reloadIfUnhandledSource(for: browser, prefix: prefix, fragment: fragment)) else {
      log("\(browser.displayName) 补救脚本编译失败")
      return false
    }
    var error: NSDictionary?
    let result = script.executeAndReturnError(&error)
    if let error {
      log("检查 \(browser.displayName) 的 Dashboard 标签页失败（\(error[NSAppleScript.errorNumber] as? Int ?? 0)）：\(error[NSAppleScript.errorMessage] ?? "")")
      return false
    }
    return result.stringValue == BrowserTabScript.reloaded
  }
}
