import Foundation

/// 在菜单或岛里点会话时，先在浏览器里找已经开着的 Dashboard 标签页切过去，找不到才新开。
///
/// 浏览器不提供「聚焦已有标签」的网址打开方式（`open URL` 永远新开一个），只能走 AppleScript。分成几段：
///  · `find`：只看不动，返回哪些标签页是 Hare（窗口、标签、对上的是第几个网址）。别的网页的地址不出脚本；
///  · `focus`：把其中一个切到最前；要打开某个会话时最后再把它的 hash 改成 `#open=…`
///    （不刷新页面，前端 deep-link.js 在 hashchange 里接着打开）；
///  · `reloadIfUnhandled`：页面没接住 hash 时的补救。
/// 选哪个由 Swift 排（`HareTab.ranked`）。第一次运行 macOS 会问一次「HareMenuBar 想要控制 Google Chrome」，点允许。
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

/// 浏览器里开着 Hare 的一个标签页
public struct HareTab: Equatable, Sendable {
  /// 先挑正看着的：最前窗口的当前标签 → 其他窗口的当前标签 → 其余标签
  public enum Place: Int, Sendable {
    case front, active, background
  }

  public let browser: SupportedBrowser
  public let place: Place
  public let windowId: String
  /// Chrome 是标签的 id；Safari 的标签没有 id，是它在窗口里的序号
  public let tabId: String
  public let origin: String

  /// 解 `BrowserTabScript.find` 的返回值，每行「窗口次序 是否当前标签 窗口id 标签 第几个网址」
  public static func parse(_ reply: String, browser: SupportedBrowser, origins: [String]) -> [HareTab] {
    reply.split(separator: "\n").compactMap { line in
      let fields = line.split(separator: " ").map(String.init)
      guard fields.count == 5, let index = Int(fields[4]), origins.indices.contains(index - 1) else { return nil }
      let place: Place = fields[1] == "0" ? .background : fields[0] == "1" ? .front : .active
      return HareTab(browser: browser, place: place, windowId: fields[2], tabId: fields[3], origin: origins[index - 1])
    }
  }

  /// 读不到的窗口的错误码（`find` 返回值里「! 错误码」的行）
  public static func unreadable(_ reply: String) -> [String] {
    reply.split(separator: "\n").filter { $0.hasPrefix("! ") }.map { String($0.dropFirst(2)) }
  }

  /// 最合适的在前：先按位置，同一位置按网址的先后（origins 里最近用的在前），再按 tabs 原来的顺序（默认浏览器先找）
  public static func ranked(_ tabs: [HareTab], origins: [String]) -> [HareTab] {
    tabs.enumerated().sorted { a, b in
      let left = [a.element.place.rawValue, origins.firstIndex(of: a.element.origin)!, a.offset]
      let right = [b.element.place.rawValue, origins.firstIndex(of: b.element.origin)!, b.offset]
      return left.lexicographicallyPrecedes(right)
    }.map(\.element)
  }
}

public enum BrowserTabScript {
  /// `focus` 的返回值：切过去了 / 标签页已经不在或换了网址
  public static let focused = "focused"
  public static let gone = "gone"
  /// `reloadIfUnhandled` 的返回值：页面没接住、已重新载入 / 页面已接住（或标签页不在了），不用管
  public static let reloaded = "reloaded"
  public static let handled = "ok"

  /// 地址是第几个网址下的页面，0 = 都不是。比到结尾的斜杠为止，`https://host:3443.evil.example` 对不上 `https://host:3443`。
  /// `/preview/` 是在新标签里打开的项目网页（site-preview.mts），不是 Dashboard，改它的 hash 没有用
  static let matcher = """
  on hareOrigin(address, origins)
    if address is missing value then return 0
    repeat with i from 1 to count of origins
      set base to (item i of origins) & "/"
      if address starts with base then
        if address starts with (base & "preview/") then return 0
        return i
      end if
    end repeat
    return 0
  end hareOrigin
  """

  /// 浏览器卡住时每个请求最多等这么久（AppleScript 默认两分钟，期间菜单栏不响应）
  private static let timeout = 3

  /// 一次取一整个窗口的地址和 id；窗口按 id 指（按次序指的话，别的窗口一动就指到另一个窗口去了）。
  /// 单个窗口取不到（Safari 的设置窗口没有标签）就跳过，记一行「! 错误码」；浏览器没应答（-1712）则整个放弃。
  public static func find(in browser: SupportedBrowser, origins: [String]) -> String {
    let list = origins.map(literal).joined(separator: ", ")
    let tabs: (ids: String, current: String)
    switch browser {
    case .chrome: tabs = ("set tabIds to id of every tab of window id winId", "active tab index of window id winId")
    case .safari: tabs = ("", "index of current tab of window id winId")
    }
    let tabId = browser == .chrome ? "(item i of tabIds)" : "i"
    return """
    \(matcher)
    set origins to {\(list)}
    set matches to ""
    with timeout of \(timeout) seconds
      tell application id "\(browser.rawValue)"
        set winIds to id of every window
        repeat with k from 1 to count of winIds
          try
            set winId to item k of winIds
            set addresses to URL of every tab of window id winId
            \(tabs.ids)
            set shown to \(tabs.current)
            repeat with i from 1 to count of addresses
              set n to my hareOrigin(item i of addresses, origins)
              if n > 0 then
                set flag to "0"
                if i is shown then set flag to "1"
                set matches to matches & k & " " & flag & " " & winId & " " & \(tabId) & " " & n & linefeed
              end if
            end repeat
          on error number code
            if code is -1712 then error number code
            set matches to matches & "! " & code & linefeed
          end try
        end repeat
      end tell
    end timeout
    return matches
    """
  }

  /// - Parameter fragment: 要打开的会话（`MenuBarConfig.openSessionFragment`）；nil = 只切过去，不动页面
  ///
  /// 窗口和标签都按 id 指，标签在窗口里的序号用之前现算：把窗口从程序坞里放出来、提到最前都会改变窗口的次序。
  /// 改 hash 放在最后，前面哪一步失败，这个标签页都没动过，换下一个标签页不会把会话打开两遍。
  public static func focus(_ tab: HareTab, fragment: String?) -> String {
    let window: String, minimized: String, current: String, locate: String, select: String, check: String
    switch tab.browser {
    case .chrome:
      window = "window id \(literal(tab.windowId))"
      minimized = "minimized"
      current = "active tab"
      locate = """
      set tabIds to id of every tab of \(window)
            repeat with i from 1 to count of tabIds
              if (item i of tabIds as text) is \(literal(tab.tabId)) then set p to i
            end repeat
      """
      select = "set active tab index of \(window) to p"
      check = """
      set shown to id of active tab of \(window)
            if (shown as text) is not \(literal(tab.tabId)) then return "\(gone)"
      """
    case .safari:
      window = "window id \(tab.windowId)"
      minimized = "miniaturized"
      current = "current tab"
      // 序号可能过时：先看原来的位置，不是了再在这个窗口里找同一个网址的
      locate = """
      set addresses to URL of every tab of \(window)
            repeat with i from (count of addresses) to 1 by -1
              if my hareOrigin(item i of addresses, origins) > 0 then set p to i
            end repeat
            if (count of addresses) >= \(tab.tabId) then
              if my hareOrigin(item \(tab.tabId) of addresses, origins) > 0 then set p to \(tab.tabId)
            end if
      """
      select = "set current tab of \(window) to tab p of \(window)"
      check = ""
    }
    let retarget = fragment.map { """
          set AppleScript's text item delimiters to "#"
          set base to text item 1 of address
          set AppleScript's text item delimiters to ""
          set URL of \(current) of \(window) to base & \(literal("#" + $0))
    """ } ?? ""
    return """
    \(matcher)
    set origins to {\(literal(tab.origin))}
    set p to 0
    with timeout of \(timeout) seconds
      tell application id "\(tab.browser.rawValue)"
        \(locate)
        if p is 0 then return "\(gone)"
        if \(minimized) of \(window) then set \(minimized) of \(window) to false
        \(select)
        set address to URL of \(current) of \(window)
        \(check)
        if my hareOrigin(address, origins) is 0 then return "\(gone)"
        set index of \(window) to 1
        activate
    \(retarget)
      end tell
    end timeout
    return "\(focused)"
    """
  }

  /// 改 hash 后过几秒再看一眼：地址里还挂着 `#<fragment>`，说明页面没接住 —— 多半是部署前打开的旧页面，
  /// 旧前端不认 hash 里的 open（新前端处理完会把它清掉）；同一个 hash 再改一遍也不触发 hashchange，
  /// 所以只能带查询参数重新载入：`<地址去掉 hash>?<fragment>`（已有查询参数就用 `&` 接上），
  /// 新载入的页面按深链接打开会话。只看刚才那个窗口里挂着这个 fragment 的标签页，已接住的不碰。
  public static func reloadIfUnhandled(_ tab: HareTab, fragment: String) -> String {
    let window = "window id " + (tab.browser == .chrome ? literal(tab.windowId) : tab.windowId)
    return """
    \(matcher)
    set origins to {\(literal(tab.origin))}
    with timeout of \(timeout) seconds
      tell application id "\(tab.browser.rawValue)"
        set addresses to URL of every tab of \(window)
        repeat with i from 1 to count of addresses
          set address to item i of addresses
          if my hareOrigin(address, origins) > 0 and address ends with \(literal("#" + fragment)) then
            set AppleScript's text item delimiters to "#"
            set base to text item 1 of address
            set AppleScript's text item delimiters to ""
            set joint to "?"
            if base contains "?" then set joint to "&"
            set URL of tab i of \(window) to base & joint & \(literal(fragment))
            return "\(reloaded)"
          end if
        end repeat
      end tell
    end timeout
    return "\(handled)"
    """
  }

  /// AppleScript 字符串字面量：反斜杠和双引号转义
  static func literal(_ s: String) -> String {
    "\"" + s.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "\"", with: "\\\"") + "\""
  }
}
