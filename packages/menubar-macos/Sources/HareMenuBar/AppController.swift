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
  private var island: IslandController?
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
    look = .loggedOut
    render()
    island = makeIsland()
    island?.linkChanged(islandLink, server: config.serverURL)
    observeSystem()

    do {
      let loaded = try ConfigStore.loadOrCreate()
      config = loaded
      if let auth = try TokenStore(account: loaded.serverURL).load() {
        startConnection(auth, config: loaded)
      } else {
        promptLogin(for: loaded)
      }
    } catch {
      showProblem(error.localizedDescription, server: config.serverURL)
    }
  }

  // MARK: - 登录

  private func promptLogin(for target: MenuBarConfig, error: String? = nil) {
    RunLoop.main.perform { MainActor.assumeIsolated { self.showLoginDialog(for: target, error: error) } }
  }

  private func showLoginDialog(for target: MenuBarConfig, error: String?) {
    guard !loginInFlight else { return }
    loginInFlight = true
    let lastNameKey = "lastUsername." + target.serverURL
    let lastName = UserDefaults.standard.string(forKey: lastNameKey)
      ?? (target.serverURL == config.serverURL ? connection?.auth.username : nil)
    guard let creds = LoginDialog.ask(server: target.serverURL, username: lastName ?? "", error: error) else {
      loginInFlight = false
      return
    }
    UserDefaults.standard.set(creds.username, forKey: lastNameKey)
    guard !creds.username.isEmpty, !creds.password.isEmpty else {
      loginInFlight = false
      promptLogin(for: target, error: MenuText.get("error.credentialsRequired"))
      return
    }

    Task {
      defer { loginInFlight = false }
      do {
        let auth = try await AuthClient(config: target).login(username: creds.username, password: creds.password)
        try TokenStore(account: target.serverURL).save(auth)
        startConnection(auth, config: target)
      } catch {
        let message = error is URLError ? connectionProblem(error) : error.localizedDescription
        promptLogin(for: target, error: message)
      }
    }
  }

  private func startConnection(_ auth: AuthSession, config: MenuBarConfig) {
    self.config = config
    tokenStore = TokenStore(account: config.serverURL)
    connection?.stop()
    tracker.updateConfig(config)
    tracker.reset()
    stopFlash()
    let conn = RelayConnection(config: config, auth: auth)
    conn.onState = { [weak self] state in self?.connectionChanged(state) }
    conn.onMessage = { [weak self] message in self?.received(message) }
    conn.onAuthRefreshed = { [weak self] fresh in
      do { try self?.tokenStore.save(fresh) } catch { self?.showProblem(error.localizedDescription, server: config.serverURL) }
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
      do { try tokenStore.delete() } catch { showProblem(error.localizedDescription, server: config.serverURL) }
      tracker.reset()
      promptLogin(for: config, error: MenuText.get("error.expired"))
    }
    render()
    island?.linkChanged(islandLink, server: config.serverURL)
  }

  private func received(_ message: RelayMessage) {
    let newlyAttention = tracker.apply(message)
    guard connection?.state == .connected else { return }
    look = .light(tracker.light)
    if !newlyAttention.isEmpty { startFlash() }
    render()
    island?.received(message, sessions: tracker.sessions, isAdmin: tracker.isAdmin)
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
    let description = look == .disconnected ? headerTitle : look.tooltip
    button.toolTip = description
    button.setAccessibilityLabel(description)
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

  // MARK: - 岛

  private func makeIsland() -> IslandController? {
    let settings = IslandSettings(defaults: .standard)
    if !settings.showsLamp { LampSwitch.set(false, for: statusItem) }
    return IslandController(settings: settings, actions: IslandActions(
      openSession: { [weak self] in self?.open($0) },
      markRead: { [weak self] in self?.markRead($0) },
      openDashboard: { [weak self] in self?.openDashboard() },
      addMachine: { [weak self] in self?.addMachine() },
      logIn: { [weak self] in self?.relogin() },
      reconnect: { [weak self] in self?.reconnect() },
      editRules: { [weak self] in self?.openConfig() },
      reloadRules: { [weak self] in self?.reloadConfig() },
      quit: { [weak self] in self?.quit() },
      showLamp: { [weak self] in if let item = self?.statusItem { LampSwitch.set($0, for: item) } },
      isHarePageInFront: { false }))
  }

  private var islandLink: IslandLink {
    switch look {
    case .light: .connected
    case .loggedOut: .loggedOut
    case .disconnected: connection?.disconnectReason.map { .disconnected(reason: $0) } ?? .connecting
    }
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
      let needsYou = tracker.needsYou
      if !needsYou.isEmpty {
        label(MenuText.get("menu.needsYou", needsYou.count), in: menu)
        appendEntries(needsYou.map(MenuEntry.session), to: menu, dark: isDarkMenuBar)
        menu.addItem(.separator())
      }
      if tracker.sessions.isEmpty {
        label(MenuText.get("menu.empty"), in: menu)
        label(MenuText.get(tracker.isAdmin ? "menu.empty.admin" : "menu.empty.user"), in: menu)
        if tracker.isAdmin { add("menu.addMachine", #selector(addMachine), to: menu) }
      }
      appendEntries(entries, to: menu, dark: isDarkMenuBar)
      menu.addItem(.separator())
    }
    if connection?.disconnectReason != nil {
      add("menu.reconnect", #selector(reconnect), to: menu)
    }
    add("menu.open", #selector(openDashboard), to: menu)
    add(look == .loggedOut ? "menu.login" : "menu.relogin", #selector(relogin), to: menu)
    let advanced = NSMenuItem(title: MenuText.get("menu.advanced"), action: nil, keyEquivalent: "")
    let submenu = NSMenu(title: advanced.title)
    add("menu.rules", #selector(openConfig), to: submenu)
    add("menu.reload", #selector(reloadConfig), to: submenu)
    advanced.submenu = submenu
    menu.addItem(advanced)
    menu.addItem(.separator())
    add("menu.quit", #selector(quit), to: menu)
  }

  private func appendEntries(_ entries: [MenuEntry], to menu: NSMenu, dark: Bool) {
    for entry in entries {
      switch entry {
      case .folder(let folder, let children, let summary):
        let item = menuItem(named: folder.name, status: summary.countText(label: MenuText.status), action: nil)
        item.image = StatusIcon.folder(for: summary.light, dark: dark)
        let submenu = NSMenu(title: folder.name)
        submenu.autoenablesItems = false
        appendEntries(children, to: submenu, dark: dark)
        item.submenu = submenu
        item.isEnabled = !children.isEmpty
        menu.addItem(item)
      case .session(let s):
        let status = MenuText.status(s.phase)
        let item = menuItem(named: s.menuName, status: status, action: #selector(openSession(_:)))
        item.target = self
        item.representedObject = s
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

  func menuWillOpen(_ menu: NSMenu) {
    stopFlash()
    render()
  }

  private var headerTitle: String {
    let user = tracker.selfUsername.map { " · \($0)" } ?? ""
    switch look {
    case .light: return "Hare\(user) · \(MenuText.get("menu.connected"))"
    case .disconnected:
      if let reason = connection?.disconnectReason {
        return MenuText.get("menu.disconnected", config.serverURL, reason)
      }
      return MenuText.get("menu.connecting", config.serverURL)
    case .loggedOut: return "Hare · \(MenuText.get("menu.loggedOut"))"
    }
  }

  private func label(_ text: String, in menu: NSMenu) {
    let item = NSMenuItem(title: text, action: nil, keyEquivalent: "")
    item.isEnabled = false
    menu.addItem(item)
  }

  private func add(_ key: String, _ action: Selector, to menu: NSMenu) {
    let item = NSMenuItem(title: MenuText.get(key), action: action, keyEquivalent: "")
    item.target = self
    menu.addItem(item)
  }

  private var browserConfig: MenuBarConfig { config.forBrowser(publicHttpsOrigin: tracker.publicHttpsOrigin) }

  /// 点会话：已经开着 Dashboard 的标签页就切过去、改 hash 让它打开那个会话（不刷新）；没开着才用深链接新开一个
  @objc private func openSession(_ sender: NSMenuItem) {
    guard let row = sender.representedObject as? TrackedSession else { return }
    open(row)
  }

  private func open(_ row: TrackedSession) {
    do {
      let url = try browserConfig.openSessionURL(machineId: row.machineId, sessionId: row.sessionId)
      let fragment = browserConfig.openSessionFragment(machineId: row.machineId, sessionId: row.sessionId)
      if openReusingTab(newTabURL: url, fragment: fragment) { markRead(row) }
    } catch {
      showProblem(error.localizedDescription, server: config.serverURL)
    }
  }

  private func markRead(_ row: TrackedSession) {
    guard let receipt = row.receipt, let conn = connection else { return }
    Task {
      do { try await conn.markRead(receipt) }
      catch { showProblem(connectionProblem(error), server: config.serverURL) }
    }
  }

  @objc private func addMachine() {
    do {
      var address = URLComponents(url: try browserConfig.apiURL("/"), resolvingAgainstBaseURL: false)!
      address.queryItems = [URLQueryItem(name: "panel", value: "machines")]
      if !NSWorkspace.shared.open(address.url!) { showProblem(MenuText.get("error.open"), server: config.serverURL) }
    } catch { showProblem(error.localizedDescription, server: config.serverURL) }
  }

  @objc private func openDashboard() {
    guard let url = URL(string: browserConfig.serverURL) else { return }
    openReusingTab(newTabURL: url, fragment: nil)
  }

  @discardableResult
  private func openReusingTab(newTabURL: URL, fragment: String?) -> Bool {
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
        return true
      }
    } catch {
      showProblem(error.localizedDescription, server: config.serverURL)
      return false
    }
    if NSWorkspace.shared.open(newTabURL) { return true }
    showProblem(MenuText.get("error.open"), server: config.serverURL)
    return false
  }

  @objc private func relogin() { promptLogin(for: config) }
  @objc private func reconnect() { connection?.reconnectNow() }

  @objc private func openConfig() {
    NSWorkspace.shared.open(ConfigStore.defaultURL)
  }

  @objc private func reloadConfig() {
    do {
      let loaded = try ConfigStore.loadOrCreate()
      if let conn = connection, conn.state != .unauthorized, loaded.serverURL == config.serverURL {
        startConnection(conn.auth, config: loaded)
      } else if let ticket = try TokenStore(account: loaded.serverURL).load() {
        startConnection(ticket, config: loaded)
      } else {
        promptLogin(for: loaded)
      }
    } catch {
      showProblem(MenuText.get("error.config", error.localizedDescription), server: config.serverURL)
    }
  }

  /// 和登录框一样从 run loop 里弹：在主队列任务里 runModal 会占住主队列，没人点掉之前状态灯不更新
  private func showProblem(_ text: String, server: String) {
    RunLoop.main.perform { MainActor.assumeIsolated {
      let alert = NSAlert()
      alert.messageText = MenuText.get("error.title")
      alert.informativeText = MenuText.get("menu.problem", server, text)
      alert.addButton(withTitle: MenuText.get("action.ok"))
      NSApp.activate(ignoringOtherApps: true)
      alert.runModal()
    } }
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
