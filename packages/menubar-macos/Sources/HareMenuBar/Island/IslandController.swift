import AppKit
import SwiftUI
import HareMenuCore

/// 把岛接到屏幕上：窗口的位置与大小、鼠标、定时、跟着显示器走。什么时候展开收起由 IslandState 决定。
///
/// 窗口只有看得见的那么大，什么都不显示时窗口也收起来，旁边的菜单栏图标照常能点。
/// 变化时先把窗口放大到装得下动画，动画结束再缩回去；放大期间鼠标不在岛上就让点击穿过去。
@MainActor
final class IslandController {
  private static let motionTime = 0.7

  private let model: IslandModel
  private let actions: IslandActions
  private let settings: IslandSettings
  private let window: IslandWindow
  private var mouse: IslandMouse!
  private var deadlineTimer: Timer?
  private var settling: DispatchWorkItem?
  private var screensChanging: DispatchWorkItem?

  init(settings: IslandSettings, actions: IslandActions) {
    let screens = IslandScreen.connected
    let screen = IslandScreen.choose(from: screens, wanted: settings.screen?.id) ?? .disconnected
    self.actions = actions
    self.settings = settings
    model = IslandModel(state: IslandState(link: .connecting), geometry: IslandGeometry(screen: screen), settings: settings)
    model.screens = screens
    window = IslandWindow(content: IslandView(model: model))
    window.onClose = { [weak self] in self?.change { $0.close() } }
    window.onPointer = { [weak self] in self?.mouse.moved() }
    model.send = { [weak self] in self?.perform($0) }
    mouse = IslandMouse(onMove: { [weak self] in self?.pointerMoved() }, onPress: { [weak self] in self?.pressed() })
    NotificationCenter.default.addObserver(
      forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
    ) { [weak self] _ in MainActor.assumeIsolated { self?.screensChanged() } }
  }

  // MARK: - 会话与连接

  func linkChanged(_ link: IslandLink, server: String) {
    model.server = server
    change { $0.linkChanged(link) }
  }

  /// sessions 是这条消息处理完之后我的全部会话
  func received(_ message: RelayMessage, sessions: [TrackedSession], isAdmin: Bool) {
    if model.isAdmin != isAdmin { model.isAdmin = isAdmin }
    var events: [IslandEvent] = []
    change { events = $0.received(message, sessions: sessions, now: Date()) }
    guard !events.isEmpty else { return }
    let waiting = events.compactMap { if case .waiting(let key) = $0 { key } else { nil } }
    // 没接显示器时不展开，没人看得到
    guard model.opensWhenWaiting, !model.screens.isEmpty, model.state.opensItself(for: waiting, now: Date()) else { return bounce() }
    if model.state.panel.isOpen { return openItself(for: waiting) }
    Task { [weak self, actions] in
      // Hare 页面就在最前面时只弹一下
      let isLooking = await actions.isHarePageInFront()
      if isLooking { self?.bounce() } else { self?.openItself(for: waiting) }
    }
  }

  /// 自己展开，不抢键盘。问浏览器的时候会话已经不等了，就不展开
  private func openItself(for sessions: [String]) {
    change { $0.openItself(for: sessions, pointer: NSEvent.mouseLocation, now: Date()) }
  }

  private func bounce() {
    guard !model.state.panel.isOpen, !model.activity.isEmpty, !NSWorkspace.shared.accessibilityDisplayShouldReduceMotion else { return }
    makeRoom(for: model.shape)
    model.isBouncing = true
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [model] in model.isBouncing = false }
  }

  // MARK: - 界面上的操作

  private func perform(_ command: IslandCommand) {
    switch command {
    case .open:
      change { $0.open(now: Date()) }
      window.makeKey()
    case .show(let page): change { $0.show(page) }
    case .markRead(let session): actions.markRead(session)
    case .openSession(let session): closeAnd { actions.openSession(session) }
    case .openDashboard: closeAnd(actions.openDashboard)
    case .addMachine: closeAnd(actions.addMachine)
    case .logIn: closeAnd(actions.logIn)
    case .editRules: closeAnd(actions.editRules)
    case .quit: closeAnd(actions.quit)
    case .reconnect:
      change { $0.show(.list) }
      actions.reconnect()
    case .reloadRules:
      change { $0.show(.list) }
      actions.reloadRules()
    case .chooseScreen(let screen):
      settings.screen = screen.map { ($0.id, $0.name) }
      model.chosenScreen = settings.screen
      moveToChosenScreen()
    case .setOpensWhenWaiting(let isOn):
      settings.opensWhenWaiting = isOn
      model.opensWhenWaiting = isOn
    case .setShowsLamp(let isOn):
      settings.showsLamp = isOn
      model.showsLamp = isOn
      actions.showLamp(isOn)
      change { _ in }
    }
  }

  private func closeAnd(_ action: () -> Void) {
    change { $0.close() }
    action()
  }

  // MARK: - 状态 → 界面

  private func change(_ body: (inout IslandState) -> Void) {
    let old = model.state
    var state = old
    body(&state)
    let activity = state.activity(lampHidden: !model.showsLamp)
    let shape = model.geometry.shape(of: state, activity: activity)
    window.takesKeys = state.panel.isOpen
    if old.panel.isOpen, !state.panel.isOpen { returnKeyboard() }
    if state.needsWindow(lampHidden: !model.showsLamp) && !window.isVisible {
      makeRoom(for: shape)
      window.orderFrontRegardless()
    } else if window.isVisible, shape != model.shape || state.panel.isPointerInside != old.panel.isPointerInside {
      makeRoom(for: shape)
    }
    if state != old { model.state = state }
    if activity != model.activity { model.activity = activity }
    if shape != model.shape { model.shape = shape }
    scheduleDeadline()
    // 岛的大小变了，停着不动的鼠标可能就在或不在岛上了
    pointerMoved()
  }

  /// 先放大窗口再动，窗口左右对称、贴着上沿，里面的内容不会跟着挪
  private func makeRoom(for shape: IslandShape) {
    // 上一次变化可能还在动，窗口在屏幕上时不能先缩小
    let before = window.isVisible ? window.frame : model.geometry.windowFrame(of: model.shape, moving: true)
    window.setFrame(before.union(model.geometry.windowFrame(of: shape, moving: true)), display: true)
    window.contentView?.layoutSubtreeIfNeeded()
    settling?.cancel()
    let work = DispatchWorkItem { [weak self] in self?.settle() }
    settling = work
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.motionTime, execute: work)
  }

  private func settle() {
    guard model.state.needsWindow(lampHidden: !model.showsLamp) else {
      window.orderOut(nil)
      return
    }
    // 展开着、鼠标在上面时有阴影，留着地方
    let hasShadow = model.state.panel.isOpen || model.state.panel.isPointerInside
    window.setFrame(model.geometry.windowFrame(of: model.shape, moving: hasShadow), display: true)
  }

  /// 收起后键盘要还给原来的窗口：面板不激活应用，只有离开屏幕时系统才把键盘交回去
  private func returnKeyboard() {
    guard window.isKeyWindow else { return }
    window.orderOut(nil)
    window.orderFrontRegardless()
  }

  // MARK: - 鼠标与定时

  private func pointerMoved() {
    let point = NSEvent.mouseLocation
    var next = model.state
    next.pointer(at: point, inside: model.geometry.contains(point, shape: model.shape), now: Date())
    if next != model.state { change { $0 = next } }
    let isOnIsland = model.state.panel.isPointerOnIsland
    if window.ignoresMouseEvents == isOnIsland { window.ignoresMouseEvents = !isOnIsland }
  }

  private func pressed() {
    pointerMoved()
    let point = NSEvent.mouseLocation
    let inside = model.geometry.contains(point, shape: model.shape)
    guard inside || model.state.panel.isOpen else { return }
    change { $0.press(inside: inside, onNotch: model.geometry.isOnNotch(point), now: Date()) }
    if model.state.panel.cause == .click, !window.isKeyWindow { window.makeKey() }
  }

  private func scheduleDeadline() {
    let due = model.state.deadline
    guard due != deadlineTimer?.fireDate else { return }
    deadlineTimer?.invalidate()
    deadlineTimer = due.map { date in
      let timer = Timer(fire: date, interval: 0, repeats: false) { [weak self] _ in
        MainActor.assumeIsolated { self?.deadlineReached() }
      }
      RunLoop.main.add(timer, forMode: .common)
      return timer
    }
  }

  private func deadlineReached() {
    deadlineTimer = nil
    pointerMoved()
    change { $0.fire(now: Date()) }
  }

  // MARK: - 显示器

  /// 合盖、插拔、唤醒时通知一连来好几次，等它们停下来再动
  private func screensChanged() {
    screensChanging?.cancel()
    let work = DispatchWorkItem { [weak self] in self?.moveToChosenScreen() }
    screensChanging = work
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.5, execute: work)
  }

  private func moveToChosenScreen() {
    model.screens = IslandScreen.connected
    guard let screen = IslandScreen.choose(from: model.screens, wanted: settings.screen?.id) else { return }
    guard screen != model.geometry.screen else {
      // 屏幕断开又接上时，系统可能把窗口挪走了
      if window.isVisible { settle() }
      return
    }
    window.orderOut(nil)
    model.geometry = IslandGeometry(screen: screen)
    model.shape = model.geometry.tuckedAway()
    change { $0.close() }
  }
}
