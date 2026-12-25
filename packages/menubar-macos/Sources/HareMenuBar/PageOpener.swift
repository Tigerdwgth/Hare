import AppKit
import HareMenuCore

/// 打开 Hare 页面：浏览器里已经开着就切过去，不管它是从哪个入口打开的；都没开着才新开一个。
/// 菜单和岛都从这里开页面；认得哪些网址见 HareMenuCore/KnownPages.swift。
@MainActor
final class PageOpener {
  enum Page: Equatable {
    case dashboard
    /// 开发机面板。前端只在载入时认 `?panel=machines`，切到已开的标签页打不开它，所以总是新开
    case machines
    case session(machineId: String, sessionId: String)
  }

  struct CannotOpen: LocalizedError {
    var errorDescription: String? { MenuText.get("error.open") }
  }

  /// 改 hash 之后多久回头检查页面接没接住：已开着、连着的页面里会话列表就在手边，接住只要几十毫秒
  private static let handoffCheckDelay: Duration = .seconds(3)

  private let log: (String) -> Void
  private let tabs: BrowserTabs
  private var config = MenuBarConfig.defaults
  /// nil = serverURL 不是网址
  private var known: KnownPages?
  private var opening: Task<Bool, Error>?

  init(log: @escaping (String) -> Void) {
    self.log = log
    tabs = BrowserTabs(log: log)
  }

  /// 启动、登录或换了配置：读这个账号以前见过的网址；还没登录时 username 为 nil
  func start(config: MenuBarConfig, username: String?) {
    self.config = config
    known = KnownPages(config: config, username: username, saved: KnownPagesStore(serverURL: config.serverURL).load())
  }

  /// 处理一条 relay 消息。开着的页面变了，就悄悄看一眼哪个是开在这台 Mac 上的（没给过权限的浏览器不看，也不弹询问）
  func apply(_ message: RelayMessage) {
    var pagesChanged = false
    update { pagesChanged = $0.apply(message) }
    guard pagesChanged, let now = known, let open = now.openNow, !open.isEmpty else { return }
    Task {
      // 看的时候又变了就不算，下一次会重新看
      guard let tab = await now.usable(tabs.find(open)).first, known?.openNow == open else { return }
      update { $0.foundHere(tab.origin) }
    }
  }

  private func update(_ change: (inout KnownPages) -> Void) {
    guard var next = known else { return }
    change(&next)
    if next.saved != known?.saved {
      do { try KnownPagesStore(serverURL: config.serverURL).save(next.saved) } catch { log("记录网址失败：\(error.localizedDescription)") }
    }
    known = next
  }

  /// 最前面的应用是不是浏览器、当前标签页正是连着 relay 的 Hare。没给过权限时算不是，不弹询问
  func isShowingHare() async -> Bool {
    guard let known, let front = NSWorkspace.shared.frontmostApplication?.bundleIdentifier,
          let browser = SupportedBrowser(rawValue: front) else { return false }
    return await tabs.find(known.openNow ?? known.all, in: browser).contains { $0.place == .front }
  }

  /// 打开一个页面，返回打开了没有；还没打开时又点了别的，前一次作废，返回 false
  func open(_ page: Page) async throws -> Bool {
    opening?.cancel()
    let task = Task { try await self.show(page) }
    opening = task
    return try await task.value
  }

  private func show(_ page: Page) async throws -> Bool {
    var fragment: String?
    if case .session(let machineId, let sessionId) = page {
      fragment = config.openSessionFragment(machineId: machineId, sessionId: sessionId)
    }
    if page != .machines, let tab = await focusOpenTab(fragment: fragment) {
      update { $0.foundHere(tab.origin) }
      if let fragment { checkHandoff(tab, fragment: fragment) }
      return true
    }
    guard !Task.isCancelled else { return false }
    guard let known else { throw ConfigError.badServerURL(config.serverURL) }
    let origin = await known.originToOpen()
    guard !Task.isCancelled else { return false }
    let target = config.forBrowser(origin: origin)
    let url = switch page {
    case .dashboard: try target.dashboardURL()
    case .machines: try target.machinesPanelURL()
    case .session(let machineId, let sessionId): try target.openSessionURL(machineId: machineId, sessionId: sessionId)
    }
    guard NSWorkspace.shared.open(url) else { throw CannotOpen() }
    return true
  }

  /// 一个标签页切不过去就换下一个；都不行（标签页刚好被挪走、关掉）就重新找一遍。没有能用的就不找了
  private func focusOpenTab(fragment: String?) async -> HareTab? {
    for _ in 0..<2 {
      guard let known else { return nil }
      let candidates = await known.usable(tabs.findAskingPermission(known.all))
      if candidates.isEmpty { return nil }
      for tab in candidates {
        if Task.isCancelled { return nil }
        if await tabs.focus(tab, fragment: fragment) { return tab }
      }
    }
    return nil
  }

  /// 页面没接住才重新载入。停在登录页的也算接住：登录页把 #open=… 换成 ?open=…，登录后就会打开会话（前端 deep-link.js）。
  /// 部署前打开的登录页不会换，载入会冲掉正在填的用户名密码，所以没连着 relay 的网址不碰
  private func checkHandoff(_ tab: HareTab, fragment: String) {
    Task {
      try await Task.sleep(for: Self.handoffCheckDelay)
      guard known?.isConnected(tab.origin) == true, await tabs.reloadIfUnhandled(tab, fragment: fragment) else { return }
      log("Dashboard 标签页没接住跳转（多半是部署前打开的旧页面），已带深链接重新载入")
    }
  }
}
