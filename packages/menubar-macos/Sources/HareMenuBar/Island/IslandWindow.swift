import AppKit
import SwiftUI

/// 承载岛的面板：不激活应用，压在菜单栏上面，跟着去每个桌面空间和全屏空间。
final class IslandWindow: NSPanel {
  /// 按了 Esc，或者开始打字
  var onClose: () -> Void = {}
  var onPointer: () -> Void = {}
  /// 只有展开时才能接键盘
  var takesKeys = false

  init(content: some View) {
    super.init(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    isOpaque = false
    backgroundColor = .clear
    hasShadow = false
    isMovable = false
    isReleasedWhenClosed = false
    hidesOnDeactivate = false
    level = NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue + 3)
    collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
    allowsToolTipsWhenApplicationIsInactive = true
    animationBehavior = .none
    ignoresMouseEvents = true
    setAccessibilityLabel("Hare")

    let host = IslandHostingView(rootView: content)
    host.sizingOptions = []
    host.addTrackingArea(NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect],
                                        owner: self))
    contentView = host
  }

  override var canBecomeKey: Bool { takesKeys }
  override var canBecomeMain: Bool { false }
  /// 系统默认会把窗口挪到菜单栏下面
  override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }

  override func cancelOperation(_ sender: Any?) { onClose() }

  /// 岛里的按钮都没接的按键才到这里。岛里没有打字的地方，打字说明你要回到原来的窗口：收起来，键盘就还回去了。
  /// Tab、方向键这些留给键盘导航
  override func keyDown(with event: NSEvent) {
    let navigation = CharacterSet(charactersIn: "\t\u{19}\u{1b}").union(CharacterSet(charactersIn: "\u{F700}"..."\u{F8FF}"))
    if let key = event.characters?.unicodeScalars.first, !navigation.contains(key) { onClose() } else { super.keyDown(with: event) }
  }

  /// 带 ⌘ 的先到这里，再到主菜单。编辑菜单在岛里用不上，让它接了会响一声
  override func performKeyEquivalent(with event: NSEvent) -> Bool {
    if super.performKeyEquivalent(with: event) { return true }
    guard event.modifierFlags.contains(.command) else { return false }
    onClose()
    return true
  }

  /// 没人接的按键，系统默认响一声
  override func noResponder(for eventSelector: Selector) {}

  // 鼠标在岛上时，移动只有这个窗口自己收得到
  override func mouseMoved(with event: NSEvent) { onPointer() }
  override func mouseEntered(with event: NSEvent) { onPointer() }
  override func mouseExited(with event: NSEvent) { onPointer() }
}

/// 应用不在前台，第一下点击也要生效，而不是只把窗口点亮
private final class IslandHostingView<Content: View>: NSHostingView<Content> {
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}
