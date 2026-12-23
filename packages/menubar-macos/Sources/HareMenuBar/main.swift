import AppKit

// LSUIElement 应用（Info.plist 里 LSUIElement=true）：不进 Dock、没有主窗口，只有菜单栏上那颗灯。
MainActor.assumeIsolated {
  let app = NSApplication.shared
  let controller = AppController()
  app.delegate = controller
  app.setActivationPolicy(.accessory)
  app.mainMenu = EditMenu.mainMenu()
  withExtendedLifetime(controller) { app.run() }
}
