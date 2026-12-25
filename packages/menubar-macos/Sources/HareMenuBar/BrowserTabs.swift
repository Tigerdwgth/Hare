import AppKit
import HareMenuCore

/// 用 AppleScript 找、切浏览器里开着的 Hare 标签页（脚本见 HareMenuCore/BrowserTabScript.swift）。
/// 日志只记浏览器名和错误码：错误说明里可能带着网页地址。
@MainActor
struct BrowserTabs {
  let log: (String) -> Void

  enum Permission: Equatable {
    case granted
    /// 还没问过用户
    case undecided
    case denied
    /// 没在运行：AppleScript 会把它拉起来，不碰
    case notRunning
  }

  /// 能不能控制这个浏览器。ask = 没问过就弹系统的询问，等用户答完才返回，所以不在主线程上问
  private static func permission(_ browser: SupportedBrowser, ask: Bool = false) async -> Permission {
    await Task.detached { currentPermission(browser, ask: ask) }.value
  }

  private nonisolated static func currentPermission(_ browser: SupportedBrowser, ask: Bool) -> Permission {
    guard !NSRunningApplication.runningApplications(withBundleIdentifier: browser.rawValue).isEmpty else { return .notRunning }
    let target = NSAppleEventDescriptor(bundleIdentifier: browser.rawValue)
    switch AEDeterminePermissionToAutomateTarget(target.aeDesc, typeWildCard, typeWildCard, ask) {
    case noErr: return .granted
    case OSStatus(errAEEventWouldRequireUserConsent): return .undecided
    case OSStatus(procNotFound): return .notRunning
    default: return .denied
    }
  }

  /// 已经给了权限的浏览器里开着的 Hare 标签页，默认浏览器的在前。不切换任何东西，不弹询问
  func find(_ origins: [String], explain: Bool = false) async -> [HareTab] {
    var tabs: [HareTab] = []
    for browser in searchOrder { tabs += await find(origins, in: browser, explain: explain) }
    return tabs
  }

  /// 同上；一个也没找到时，再去还没问过权限的浏览器里找（macOS 会问一次「HareMenuBar 想要控制 Google Chrome」）
  func findAskingPermission(_ origins: [String]) async -> [HareTab] {
    let tabs = await find(origins, explain: true)
    guard tabs.isEmpty else { return tabs }
    for browser in searchOrder where await Self.permission(browser) == .undecided {
      _ = await Self.permission(browser, ask: true)
      let tabs = await find(origins, in: browser, explain: true)
      if !tabs.isEmpty { return tabs }
    }
    for browser in searchOrder where await Self.permission(browser) == .denied {
      log("没有控制 \(browser.displayName) 的权限：系统设置 → 隐私与安全性 → 自动化 → HareMenuBar 里勾上 \(browser.displayName)")
    }
    return []
  }

  func focus(_ tab: HareTab, fragment: String?) async -> Bool {
    await run(BrowserTabScript.focus(tab, fragment: fragment), in: tab.browser, doing: "切到标签页") == BrowserTabScript.focused
  }

  /// 页面没接住 `#open=…`（部署前打开的旧页面）就带深链接重新载入那个标签页。返回是否重新载入了
  func reloadIfUnhandled(_ tab: HareTab, fragment: String) async -> Bool {
    await run(BrowserTabScript.reloadIfUnhandled(tab, fragment: fragment), in: tab.browser, doing: "检查标签页") == BrowserTabScript.reloaded
  }

  /// 默认浏览器先找
  private var searchOrder: [SupportedBrowser] {
    let defaultBrowser = NSWorkspace.shared.urlForApplication(toOpen: URL(string: "https://example.com")!)
    return SupportedBrowser.searchOrder(defaultBundleId: defaultBrowser.flatMap { Bundle(url: $0)?.bundleIdentifier })
  }

  /// explain：没找到时在日志里写一行原因（要打开页面时才写，自己悄悄看的不写）
  func find(_ origins: [String], in browser: SupportedBrowser, explain: Bool = false) async -> [HareTab] {
    guard await Self.permission(browser) == .granted,
          let reply = await run(BrowserTabScript.find(in: browser, origins: origins), in: browser, doing: "找标签页") else { return [] }
    let tabs = HareTab.parse(reply, browser: browser, origins: origins)
    if explain, tabs.isEmpty {
      let errors = HareTab.unreadable(reply)
      log("\(browser.displayName) 里没有 Hare 标签页" + (errors.isEmpty ? "" : "，\(errors.count) 个窗口读不到（\(errors.joined(separator: "、"))）"))
    }
    return tabs
  }

  private func run(_ source: String, in browser: SupportedBrowser, doing step: String) async -> String? {
    switch await AppleScriptRunner.run(source) {
    case .success(let reply): return reply
    case .failure(let failure):
      log("\(browser.displayName) \(step)失败（\(failure.code)）")
      return nil
    }
  }
}
