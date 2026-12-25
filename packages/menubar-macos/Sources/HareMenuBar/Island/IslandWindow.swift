import AppKit
import SwiftUI

/// 承载岛的面板：不激活应用，压在菜单栏上面，跟着去每个桌面空间和全屏空间。
final class IslandWindow: NSPanel {
  var onEscape: () -> Void = {}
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

  override func cancelOperation(_ sender: Any?) { onEscape() }

  // 鼠标在岛上时，移动只有这个窗口自己收得到
  override func mouseMoved(with event: NSEvent) { onPointer() }
  override func mouseEntered(with event: NSEvent) { onPointer() }
  override func mouseExited(with event: NSEvent) { onPointer() }
}

/// 应用不在前台，第一下点击也要生效，而不是只把窗口点亮
private final class IslandHostingView<Content: View>: NSHostingView<Content> {
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}
