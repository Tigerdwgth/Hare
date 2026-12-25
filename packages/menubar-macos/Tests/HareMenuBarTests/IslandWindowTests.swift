import AppKit
import SwiftUI
import Testing
import HareMenuCore
@testable import HareMenuBar

/// 真的面板和界面，窗口从不上屏。没上屏的窗口收不到鼠标点击，按钮就按 VoiceOver 的办法去按。
@MainActor
@Suite(.serialized)
final class IslandWindowTests {
  private let words: MenuWords
  private let model: IslandModel
  private let window: IslandWindow
  private let screen = IslandScreen(id: "A", name: "Built-in", frame: CGRect(x: 0, y: 0, width: 1512, height: 982),
                                    isBuiltin: true, isMain: true, notch: CGSize(width: 189, height: 32), menuBarHeight: 33)

  init() throws {
    _ = OffscreenApplication.shared
    words = try MenuWords("en")
    var tracker = SessionTracker(config: .defaults)
    var state = IslandState(link: .connected)
    for message in [
      RelayMessage.whoami(username: "alice", role: "user", publicHttpsOrigin: nil),
      .activeSessions(machineId: "workbox", sessions: [
        ActiveSession(sessionId: "ask", statusPhase: .permission, statusAt: 1000),
        ActiveSession(sessionId: "fresh", statusPhase: .done, statusAt: 1000, completionId: "c1", completionUnread: true),
      ]),
    ] {
      tracker.apply(message)
      _ = state.received(message, sessions: tracker.sessions, now: Date())
    }
    state.openItself(for: ["workbox::ask"], pointer: .zero, now: Date())
    let geometry = IslandGeometry(screen: screen)
    model = IslandModel(state: state, geometry: geometry, settings: IslandSettings(defaults: .standard))
    model.shape = geometry.shape(of: state, activity: IslandActivity())
    let shown = model
    window = MenuText.$bundle.withValue(words.bundle) {
      let window = IslandWindow(content: IslandView(model: shown))
      window.setFrame(geometry.windowFrame(of: shown.shape, moving: true), display: false)
      window.contentView?.layoutSubtreeIfNeeded()
      RunLoop.main.run(until: Date() + 0.1)
      return window
    }
  }

  deinit { words.remove() }

  /// VoiceOver 看得到的全部元素：名字 → 元素
  private func elements() throws -> [String: NSObject] {
    OffscreenApplication.shared.accessibilitySetValue(true, forAttribute: NSAccessibility.Attribute(rawValue: "AXEnhancedUserInterface"))
    RunLoop.main.run(until: Date() + 0.2)
    var found: [String: NSObject] = [:]
    func visit(_ element: Any) {
      guard let element = element as? NSObject else { return }
      // 静态文字的内容在 value 里
      for name in [(element as AnyObject).accessibilityLabel?(), element.value(forKey: "accessibilityValue") as? String] {
        if let name, !name.isEmpty { found[name] = element }
      }
      for child in (element as AnyObject).accessibilityChildren?() ?? [] { visit(child) }
    }
    visit(try #require(window.contentView))
    return found
  }

  private func press(_ label: String, in elements: [String: NSObject]) {
    let element = elements[label]
    #expect(element != nil, "没有「\(label)」，只有 \(elements.keys.sorted())")
    _ = (element as AnyObject?)?.accessibilityPerformPress?()
  }

  @Test func rowsAndTheirButtonsHaveNamesAndDoWhatTheySay() throws {
    try MenuText.$bundle.withValue(words.bundle) {
      var sent: [String] = []
      model.send = { command in
        switch command {
        case .openSession(let session): sent.append("open \(session.sessionId)")
        case .markRead(let session): sent.append("read \(session.receipt?.completionId ?? "-")")
        case .show(.menu): sent.append("menu")
        case .openDashboard: sent.append("dashboard")
        default: sent.append("other")
        }
      }
      let elements = try elements()
      let ask = try #require(elements.keys.first { $0.hasPrefix("ask, Needs approval, ") }, "\(elements.keys.sorted())")
      let fresh = try #require(elements.keys.first { $0.hasPrefix("fresh, Done, ") }, "\(elements.keys.sorted())")
      for label in [ask, fresh, "Mark as read", "Menu", "Open dashboard"] { press(label, in: elements) }
      #expect(sent == ["open ask", "open fresh", "read c1", "menu", "dashboard"])
      #expect(elements["1 waiting for you"] != nil)
      #expect(elements["1 finished, unread"] != nil)
    }
  }

  @Test func theClosedIslandIsOneButtonThatOpensIt() throws {
    try MenuText.$bundle.withValue(words.bundle) {
      var state = model.state
      state.close()
      model.state = state
      model.activity = state.activity(lampHidden: false)
      model.shape = model.geometry.shape(of: state, activity: model.activity)
      var opened = false
      model.send = { if case .open = $0 { opened = true } }
      let island = try #require(try elements()["Hare"])
      #expect(island.value(forKey: "accessibilityValue") as? String == "1 waiting for you")
      _ = (island as AnyObject).accessibilityPerformPress?()
      #expect(opened)
    }
  }

  /// 带 ⌘ 的由应用对象先问当前窗口（没上屏的窗口当不了，这里直接问它），再问主菜单
  private func type(_ characters: String, keyCode: UInt16, modifiers: NSEvent.ModifierFlags = []) throws {
    let event = try #require(NSEvent.keyEvent(
      with: .keyDown, location: .zero, modifierFlags: modifiers, timestamp: 0, windowNumber: window.windowNumber, context: nil,
      characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: keyCode))
    if modifiers.contains(.command) { #expect(window.performKeyEquivalent(with: event)) } else { window.sendEvent(event) }
  }

  /// 点开岛以后键盘在岛里：Esc 收起；直接打字也收起，键盘还给原来的窗口。方向键和 Tab 不收
  @Test func escapeAndTypingClose() throws {
    var closed = 0
    window.onClose = { closed += 1 }
    try type("\u{1b}", keyCode: 53)
    #expect(closed == 1)
    for (characters, keyCode) in [("a", 0), ("\r", 36), (" ", 49), ("\u{7f}", 51)] as [(String, UInt16)] { try type(characters, keyCode: keyCode) }
    #expect(closed == 5)
    try type("c", keyCode: 8, modifiers: .command)
    #expect(closed == 6)
    for (characters, keyCode) in [("\t", 48), ("\u{F701}", 125)] as [(String, UInt16)] { try type(characters, keyCode: keyCode) }
    #expect(closed == 6)
  }

  /// 系统默认的 noResponder 会响一声，岛不出声
  @Test func keysNobodyTakesMakeNoSound() throws {
    let implementation = class_getInstanceMethod(IslandWindow.self, #selector(NSResponder.noResponder(for:))).map(method_getImplementation)
    #expect(implementation != class_getInstanceMethod(NSPanel.self, #selector(NSResponder.noResponder(for:))).map(method_getImplementation))
  }

  @Test func thePanelTakesTheKeyboardOnlyWhenAllowedAndNeverTheApplication() {
    #expect(!window.canBecomeKey)
    window.takesKeys = true
    #expect(window.canBecomeKey)
    #expect(!window.canBecomeMain)
    #expect(window.styleMask.contains(.nonactivatingPanel))
    #expect(window.collectionBehavior.isSuperset(of: [.canJoinAllSpaces, .fullScreenAuxiliary]))
    // 贴着屏幕上沿、压住菜单栏，系统不能把它往下挪
    let frame = model.geometry.windowFrame(of: model.shape, moving: false)
    #expect(window.constrainFrameRect(frame, to: NSScreen.main) == frame)
  }
}
