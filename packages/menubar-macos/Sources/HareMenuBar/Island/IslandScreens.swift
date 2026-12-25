import AppKit
import ColorSync
import HareMenuCore

extension IslandScreen {
  @MainActor
  static var connected: [IslandScreen] { NSScreen.screens.compactMap(IslandScreen.init) }

  @MainActor
  private init?(_ screen: NSScreen) {
    guard let display = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? CGDirectDisplayID,
          let uuid = CGDisplayCreateUUIDFromDisplayID(display)?.takeRetainedValue() else { return nil }
    var notch: CGSize?
    if let left = screen.auxiliaryTopLeftArea, let right = screen.auxiliaryTopRightArea {
      // 两边各多出 2 点，盖住刘海的边
      notch = CGSize(width: right.minX - left.maxX + 4, height: screen.safeAreaInsets.top)
    }
    self.init(id: CFUUIDCreateString(nil, uuid) as String, name: screen.localizedName, frame: screen.frame,
              isBuiltin: CGDisplayIsBuiltin(display) != 0, isMain: display == CGMainDisplayID(), notch: notch,
              menuBarHeight: screen.frame.maxY - screen.visibleFrame.maxY)
  }
}
