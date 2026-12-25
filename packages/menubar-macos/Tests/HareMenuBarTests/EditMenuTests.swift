import AppKit
import Testing
@testable import HareMenuBar

/// 不显示窗口、不抢焦点：窗口从不上屏，由应用对象把它报成当前窗口，快捷键就按平时的路径找到里面的输入框。
/// 一个进程只有一个应用对象，谁先用到就由谁建，所以别的界面测试也从这里取。
final class OffscreenApplication: NSApplication {
  nonisolated(unsafe) static var window: NSWindow?
  override var keyWindow: NSWindow? { Self.window }
  override var mainWindow: NSWindow? { Self.window }
}

@MainActor
@Test func editShortcutsReachThePasswordField() throws {
  let app = OffscreenApplication.shared
  let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 60), styleMask: [.titled], backing: .buffered, defer: true)
  let field = NSSecureTextField(string: "secret")
  window.contentView?.addSubview(field)
  OffscreenApplication.window = window
  window.makeFirstResponder(field)
  let editor = try #require(field.currentEditor())
  editor.selectedRange = NSRange(location: 0, length: 0)

  app.mainMenu = EditMenu.mainMenu()
  let selectAll = try #require(NSEvent.keyEvent(
    with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0, windowNumber: window.windowNumber, context: nil,
    characters: "a", charactersIgnoringModifiers: "a", isARepeat: false, keyCode: 0))
  #expect(app.mainMenu?.performKeyEquivalent(with: selectAll) == true)
  #expect(editor.selectedRange == NSRange(location: 0, length: 6))

  let edit = try #require(app.mainMenu?.item(at: 1)?.submenu)
  #expect(edit.items.map(\.keyEquivalent) == ["z", "x", "c", "v", "a"])
  let paste = try #require(edit.items.first { $0.keyEquivalent == "v" })
  #expect(app.target(forAction: try #require(paste.action), to: nil, from: paste) as? NSText === editor)
}
