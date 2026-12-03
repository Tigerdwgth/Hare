import AppKit
import Network
import HareMenuCore

/// 菜单栏应用的接线：钥匙串里的票 → relay 连接 → SessionTracker（灯色状态机）→ 图标与下拉菜单。
/// 只显示灯与「机器:会话名」，任何消息 / 回答内容都不显示（relay 下发的那些字段根本不解码）。
@MainActor
final class AppController: NSObject, NSApplicationDelegate, NSMenuDelegate {
  private var config = MenuBarConfig.defaults
  private var tracker = SessionTracker(config: .defaults)
  private var connection: RelayConnection?
  private var tokenStore: TokenStore!
  private var statusItem: NSStatusItem!
  private let menu = NSMenu()
  private var look: IconLook = .disconnected
  private var flashUntil: Date?
  private var flashTimer: Timer?
  private var flashDim = false
  private var pathMonitor: NWPathMonitor?
  private var lastPathSignature: String?
  private var loginInFlight = false
  private var lastSummary = ""
  /// 与 install.sh 的 STATUS_ITEM_NAME 一致
  static let statusItemAutosaveName = "HareMenuBarLight"

  func applicationDidFinishLaunching(_ notification: Notification) {
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    // 固定的 autosaveName：位置与显隐记在 defaults 的「NSStatusItem Preferred Position / Visible <名字>」，
    // 不随创建顺序变（默认名 Item-0）。新加的图标默认排在最左，带刘海的机器上会被挡住 ——
    // install.sh 首次安装时写一个靠右的默认位置（见 README）。
    statusItem.autosaveName = Self.statusItemAutosaveName
    menu.delegate = self
    menu.autoenablesItems = false
    statusItem.menu = menu
    loadConfig()
    render()
    observeSystem()

    do {
      if let auth = try tokenStore.load() {
        startConnection(auth)
        return
      }
    } catch {
      log("读钥匙串失败：\(error)")
    }
    look = .loggedOut
    render()
    promptLogin(error: nil)
  }

  // MARK: - 配置

  private func loadConfig() {
    do {
      config = try ConfigStore.loadOrCreate()
    } catch {
      log("配置文件读不了，用默认值：\(error)")
      config = .defaults
    }
    tracker.updateConfig(config)
    tokenStore = TokenStore(account: config.serverURL)
  }

  // MARK: - 登录

  /// 登录框从 run loop 源里弹（不在 GCD 主队列的 block 里）：runModal 的嵌套 run loop 期间主队列照常排空
  private func promptLogin(error: String?) {
    RunLoop.main.perform { MainActor.assumeIsolated { self.showLoginDialog(error: error) } }
  }

  private func showLoginDialog(error: String?) {
    guard !loginInFlight else { return }
    guard let creds = LoginDialog.ask(server: config.serverURL, username: "admin", error: error) else {
      look = .loggedOut
      render()
      return
    }
    guard !creds.username.isEmpty, !creds.password.isEmpty else {
      promptLogin(error: "用户名和密码都要填")
      return
    }
    loginInFlight = true
    let client = AuthClient(config: config)
    Task {
      do {
        let auth = try await client.login(username: creds.username, password: creds.password)
        self.loginInFlight = false
        do { try self.tokenStore.save(auth) } catch { self.log("登录票存钥匙串失败：\(error)") }
        self.log("已登录：\(auth.username)")
        self.startConnection(auth)
      } catch AuthError.unauthorized {
        self.loginInFlight = false
        self.promptLogin(error: "用户名或密码不对")
      } catch {
        self.loginInFlight = false
        self.promptLogin(error: "\(error)")
      }
    }
  }

  private func startConnection(_ auth: AuthSession) {
    connection?.stop()
    tracker.reset()
    let conn = RelayConnection(config: config, auth: auth)
    conn.onState = { [weak self] state in self?.connectionChanged(state) }
    conn.onMessage = { [weak self] message in self?.received(message) }
    conn.onAuthRefreshed = { [weak self] fresh in
      do { try self?.tokenStore.save(fresh) } catch { self?.log("续期票存钥匙串失败：\(error)") }
    }
    connection = conn
    conn.start()
  }

  private func connectionChanged(_ state: RelayConnection.State) {
    log("连接状态：\(state)")
    switch state {
    case .connected:
      look = .light(tracker.light)
    case .connecting, .retrying, .stopped:
      look = .disconnected
    case .unauthorized:
      look = .loggedOut
      try? tokenStore.delete()
      tracker.reset()
      promptLogin(error: "登录已失效，请重新登录")
    }
    render()
  }

  private func received(_ message: RelayMessage) {
    let newlyAttention = tracker.apply(message)
    guard connection?.state == .connected else { return }
    look = .light(tracker.light)
    if !newlyAttention.isEmpty { startFlash() }
    render()
    logSummaryIfChanged()
  }

  /// 日志里只记聚合灯色与各状态计数（不写会话名与内容），变了才记
  private func logSummaryIfChanged() {
    let summary = tracker.summary
    guard summary != lastSummary else { return }
    lastSummary = summary
    log(summary)
  }

  // MARK: - 图标与闪烁

  private var isDarkMenuBar: Bool {
    let appearance = statusItem?.button?.effectiveAppearance ?? NSApp.effectiveAppearance
    return appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
  }

  private func render() {
    guard let button = statusItem?.button else { return }
    button.image = StatusIcon.image(look, dark: isDarkMenuBar, dimmed: flashDim)
    button.toolTip = look.tooltip
    button.setAccessibilityLabel(look.tooltip)
  }

  /// 「弹」= 灯闪几下：不弹窗、不出声、不显示内容
  private func startFlash() {
    guard config.flashSeconds > 0 else { return }
    flashUntil = Date().addingTimeInterval(config.flashSeconds)
    guard flashTimer == nil else { return }
    flashTimer = Timer.scheduledTimer(withTimeInterval: 0.35, repeats: true) { [weak self] _ in
      MainActor.assumeIsolated { self?.flashTick() }
    }
  }

  private func flashTick() {
    if let until = flashUntil, Date() < until {
      flashDim.toggle()
    } else {
      stopFlash()
    }
    render()
  }

  private func stopFlash() {
    flashTimer?.invalidate()
    flashTimer = nil
    flashUntil = nil
    flashDim = false
  }

  // MARK: - 菜单

  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    let header = NSMenuItem(title: headerTitle, action: nil, keyEquivalent: "")
    header.isEnabled = false
    menu.addItem(header)
    menu.addItem(.separator())

    if case .light = look {
      let entries = tracker.menuEntries
      if entries.isEmpty {
        let none = NSMenuItem(title: "没有你的会话", action: nil, keyEquivalent: "")
        none.isEnabled = false
        menu.addItem(none)
      }
      appendEntries(entries, to: menu, dark: isDarkMenuBar)
      menu.addItem(.separator())
    }

    add("打开 Dashboard", #selector(openDashboard))
    if case .loggedOut = look {
      add("登录…", #selector(relogin))
    } else {
      add("重新登录…", #selector(relogin))
    }
    add("编辑排除规则…", #selector(openConfig))
    add("重新载入配置", #selector(reloadConfig))
    menu.addItem(.separator())
    add("退出 HareMenuBar", #selector(quit))
  }

  private func appendEntries(_ entries: [MenuEntry], to menu: NSMenu, dark: Bool) {
    for entry in entries {
      switch entry {
      case .folder(let folder, let children, let summary):
        let item = menuItem(named: folder.name, status: summary.countText(), action: nil)
        item.image = StatusIcon.folder(for: summary.light, dark: dark)
        let submenu = NSMenu(title: folder.name)
        submenu.autoenablesItems = false
        appendEntries(children, to: submenu, dark: dark)
        item.submenu = submenu
        item.isEnabled = !children.isEmpty
        menu.addItem(item)
      case .session(let s):
        let status = Bundle.main.localizedString(forKey: s.phase.label, value: nil, table: "SessionStatus")
        let item = menuItem(named: s.menuName, status: status, action: #selector(openSession(_:)))
        item.target = self
        item.representedObject = [s.machineId, s.sessionId]
        item.image = StatusIcon.dot(for: s.phase, dark: dark)
        menu.addItem(item)
      }
    }
  }

  private func menuItem(named name: String, status: String, action: Selector?) -> NSMenuItem {
    let item = NSMenuItem(title: name, action: action, keyEquivalent: "")
    guard !status.isEmpty else { return item }
    let title = NSMutableAttributedString(string: name, attributes: [.font: NSFont.menuFont(ofSize: 0)])
    title.append(NSAttributedString(string: "  \(status)", attributes: [
      .font: NSFont.menuFont(ofSize: NSFont.smallSystemFontSize),
      .foregroundColor: NSColor.secondaryLabelColor,
    ]))
    item.attributedTitle = title
    item.setAccessibilityLabel("\(name), \(status)")
    return item
  }

  /// 点开菜单 = 看过了：「完成 · 等你」回到空闲，灯回到常态（菜单里仍按点开前的状态显示，让人看到是哪个完成了）
  func menuWillOpen(_ menu: NSMenu) {
    stopFlash()
    if tracker.acknowledge(), case .light = look { look = .light(tracker.light) }
    render()
    logSummaryIfChanged()
  }

  private var headerTitle: String {
    let user = tracker.selfUsername.map { " · \($0)" } ?? ""
    switch look {
    case .light: return "Hare\(user) · 已连接"
    case .disconnected: return "Hare · 连接中…"
    case .loggedOut: return "Hare · 未登录"
    }
  }

  private func add(_ title: String, _ action: Selector) {
    let item = NSMenuItem(title: title, action: action, keyEquivalent: "")
    item.target = self
    menu.addItem(item)
  }

  private var browserConfig: MenuBarConfig { config.forBrowser(publicHttpsOrigin: tracker.publicHttpsOrigin) }

  /// 点会话：已经开着 Dashboard 的标签页就切过去、改 hash 让它打开那个会话（不刷新）；没开着才用深链接新开一个
  @objc private func openSession(_ sender: NSMenuItem) {
    guard let ref = sender.representedObject as? [String], ref.count == 2 else { return }
    do {
      let url = try browserConfig.openSessionURL(machineId: ref[0], sessionId: ref[1])
      let fragment = browserConfig.openSessionFragment(machineId: ref[0], sessionId: ref[1])
      openReusingTab(newTabURL: url, fragment: fragment)
    } catch {
      log("\(error)")
    }
  }

  @objc private func openDashboard() {
    guard let url = URL(string: browserConfig.serverURL) else { return }
    openReusingTab(newTabURL: url, fragment: nil)
  }

  private func openReusingTab(newTabURL: URL, fragment: String?) {
    do {
      let prefix = try browserConfig.dashboardTabPrefix()
      if case .focused(let browser) = BrowserTabs.focusDashboard(prefix: prefix, fragment: fragment, sampleURL: newTabURL, log: log) {
        if let fragment {
          DispatchQueue.main.asyncAfter(deadline: .now() + BrowserTabs.handoffCheckDelay) { [weak self] in
            guard let self else { return }
            if BrowserTabs.reloadIfUnhandled(browser: browser, prefix: prefix, fragment: fragment, log: self.log) {
              self.log("Dashboard 标签页没接住跳转（多半是部署前打开的旧页面），已带深链接重新载入")
            }
          }
        }
        return
      }
    } catch {
      log("\(error)")
    }
    NSWorkspace.shared.open(newTabURL)
  }

  @objc private func relogin() {
    connection?.stop()
    connection = nil
    try? tokenStore.delete()
    tracker.reset()
    stopFlash()
    look = .loggedOut
    render()
    promptLogin(error: nil)
  }

  @objc private func openConfig() {
    NSWorkspace.shared.open(ConfigStore.defaultURL)
  }

  @objc private func reloadConfig() {
    let oldServer = config.serverURL
    loadConfig()
    guard let conn = connection else { return }
    if config.serverURL != oldServer {
      // 换了服务器：旧票不通用，重新登录
      relogin()
    } else {
      startConnection(conn.auth)   // 排除规则变了：重连一次拿全量列表重新过滤
    }
  }

  @objc private func quit() {
    connection?.stop()
    NSApp.terminate(nil)
  }

  // MARK: - 睡眠唤醒 / 网络切换 / 外观

  private func observeSystem() {
    NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.log("睡眠唤醒，重连")
        self?.connection?.reconnectNow()
      }
    }
    DistributedNotificationCenter.default().addObserver(
      forName: Notification.Name("AppleInterfaceThemeChangedNotification"), object: nil, queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated { self?.render() }
    }
    let monitor = NWPathMonitor()
    monitor.pathUpdateHandler = { [weak self] path in
      // 网卡 / 地址变了才算切网；第一次回调只是初始状态
      let signature = "\(path.status)|" + path.availableInterfaces.map(\.name).joined(separator: ",")
      let satisfied = path.status == .satisfied
      Task { @MainActor in self?.pathChanged(signature: signature, satisfied: satisfied) }
    }
    monitor.start(queue: .global(qos: .utility))
    pathMonitor = monitor
  }

  private func pathChanged(signature: String, satisfied: Bool) {
    defer { lastPathSignature = signature }
    guard let last = lastPathSignature, last != signature, satisfied else { return }
    log("网络变化（\(signature)），重连")
    connection?.reconnectNow()
  }

  private func log(_ text: String) {
    let ts = ISO8601DateFormatter().string(from: Date())
    FileHandle.standardError.write(Data("[\(ts)] \(text)\n".utf8))
  }
}
