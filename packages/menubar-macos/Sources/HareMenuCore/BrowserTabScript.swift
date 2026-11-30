import Foundation

/// 点菜单里的会话时，先在浏览器里找已经开着的 Dashboard 标签页切过去，找不到才新开。
///
/// 浏览器不提供「聚焦已有标签」的网址打开方式（`open URL` 永远新开一个），只能走 AppleScript：
/// 遍历窗口和标签，地址以 Dashboard 前缀开头的第一个就是它 —— 切成当前标签、窗口提到最前、激活浏览器；
/// 要打开某个会话时再把它的 hash 改成 `#open=…`（不刷新页面，前端 deep-link.js 在 hashchange 里接着打开）。
/// 第一次运行 macOS 会问一次「HareMenuBar 想要控制 Google Chrome」，点允许。
public enum SupportedBrowser: String, CaseIterable, Sendable {
  case chrome = "com.google.Chrome"
  case safari = "com.apple.Safari"

  public var displayName: String {
    switch self {
    case .chrome: return "Google Chrome"
    case .safari: return "Safari"
    }
  }

  /// 默认浏览器排第一，其余支持的随后（Dashboard 可能开在不是默认的那个浏览器里）
  public static func searchOrder(defaultBundleId: String?) -> [SupportedBrowser] {
    let first = allCases.filter { $0.rawValue.caseInsensitiveCompare(defaultBundleId ?? "") == .orderedSame }
    return first + allCases.filter { !first.contains($0) }
  }
}

public enum BrowserTabScript {
  /// 脚本返回值：找到并切过去了 / 没有 Dashboard 标签页
  public static let focused = "focused"
  public static let notFound = "none"

  /// - Parameters:
  ///   - prefix: Dashboard 标签页的地址前缀（`MenuBarConfig.dashboardTabPrefix()`）
  ///   - fragment: 要打开的会话（`MenuBarConfig.openSessionFragment`）；nil = 只切过去，不动页面
  public static func source(for browser: SupportedBrowser, prefix: String, fragment: String?) -> String {
    let p = literal(prefix)
    let f = literal(fragment ?? "")
    // 只改 hash：base 取地址 # 之前的部分，保持路径和查询参数不变，页面不会刷新
    let retarget = """
          if \(f) is not "" then
            set AppleScript's text item delimiters to "#"
            set base to text item 1 of u
            set AppleScript's text item delimiters to ""
            set URL of t to base & "#" & \(f)
          end if
    """
    switch browser {
    case .chrome:
      return """
      tell application id "\(browser.rawValue)"
        repeat with w in windows
          set n to count of tabs of w
          repeat with i from 1 to n
            set t to tab i of w
            set u to ""
            try
              set u to URL of t
            end try
            if u starts with \(p) then
      \(retarget)
              if minimized of w then set minimized of w to false
              set active tab index of w to i
              set index of w to 1
              activate
              return "\(focused)"
            end if
          end repeat
        end repeat
      end tell
      return "\(notFound)"
      """
    case .safari:
      return """
      tell application id "\(browser.rawValue)"
        repeat with w in windows
          set n to count of tabs of w
          repeat with i from 1 to n
            set t to tab i of w
            set u to ""
            try
              set u to URL of t
            end try
            if u is missing value then set u to ""
            if u starts with \(p) then
      \(retarget)
              if miniaturized of w then set miniaturized of w to false
              set current tab of w to t
              set index of w to 1
              activate
              return "\(focused)"
            end if
          end repeat
        end repeat
      end tell
      return "\(notFound)"
      """
    }
  }

  /// 补救脚本的返回值：页面没接住、已重新载入 / 页面已接住（或标签页不在了），不用管
  public static let reloaded = "reloaded"
  public static let handled = "ok"

  /// 改 hash 后过几秒再看一眼：地址里还挂着 `#<fragment>`，说明页面没接住 —— 多半是部署前打开的旧页面，
  /// 旧前端不认 hash 里的 open（新前端处理完会把它清掉）；同一个 hash 再改一遍也不触发 hashchange，
  /// 所以只能带查询参数重新载入：`<地址去掉 hash>?<fragment>`（已有查询参数就用 `&` 接上），
  /// 新载入的页面按深链接打开会话。只处理挂着这个 fragment 的标签页，用户已切走的、已接住的不碰。
  public static func reloadIfUnhandledSource(for browser: SupportedBrowser, prefix: String, fragment: String) -> String {
    let p = literal(prefix)
    let mark = literal("#" + fragment)
    let f = literal(fragment)
    let missing = browser == .safari ? "\n          if u is missing value then set u to \"\"" : ""
    return """
    tell application id "\(browser.rawValue)"
      repeat with w in windows
        repeat with t in tabs of w
          set u to ""
          try
            set u to URL of t
          end try\(missing)
          if u starts with \(p) and u ends with \(mark) then
            set AppleScript's text item delimiters to "#"
            set base to text item 1 of u
            set AppleScript's text item delimiters to ""
            if base contains "?" then
              set URL of t to base & "&" & \(f)
            else
              set URL of t to base & "?" & \(f)
            end if
            return "\(reloaded)"
          end if
        end repeat
      end repeat
    end tell
    return "\(handled)"
    """
  }

  /// AppleScript 字符串字面量：反斜杠和双引号转义
  static func literal(_ s: String) -> String {
    "\"" + s.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
  }
}
