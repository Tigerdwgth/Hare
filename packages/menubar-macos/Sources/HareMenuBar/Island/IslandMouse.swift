import AppKit

/// 全局的鼠标移动与按下。只看鼠标在哪里，不改、不转发事件，不需要辅助功能授权。
/// 移动每 33 毫秒最多处理一次，处理时读当时的位置，所以停下来以后的位置不会漏掉。
@MainActor
final class IslandMouse {
  private static let interval = 0.033
  private let onMove: () -> Void
  private var isPending = false
  private var monitors: [Any] = []

  init(onMove: @escaping () -> Void, onPress: @escaping () -> Void) {
    self.onMove = onMove
    let presses: NSEvent.EventTypeMask = [.leftMouseDown, .rightMouseDown]
    monitors = [
      NSEvent.addGlobalMonitorForEvents(matching: .mouseMoved) { [weak self] _ in MainActor.assumeIsolated { self?.moved() } },
      NSEvent.addGlobalMonitorForEvents(matching: presses) { _ in MainActor.assumeIsolated(onPress) },
      NSEvent.addLocalMonitorForEvents(matching: presses) { event in
        MainActor.assumeIsolated(onPress)
        return event
      },
    ].compactMap { $0 }
  }

  func moved() {
    guard !isPending else { return }
    isPending = true
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.interval) { [weak self] in
      guard let self else { return }
      isPending = false
      onMove()
    }
  }
}
