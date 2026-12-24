import SwiftUI
import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {}

/// The app has one window (Info.plist names this class).
final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  let model = AppModel()

  func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
    guard let scene = scene as? UIWindowScene else { return }
    let window = UIWindow(windowScene: scene)
    self.window = window
    var saved = session.stateRestorationActivity.flatMap(SavedState.init)
    #if DEBUG
    if ProcessInfo.processInfo.arguments.contains("-fresh") {
      model.forgetEverything()
      saved = nil
    }
    #endif
    model.start(from: saved)
    if let link = options.urlContexts.first?.url { model.take(link) }
    window.rootViewController = UIHostingController(rootView: RootView(model: model) { [weak window] in window?.overrideUserInterfaceStyle = $0 })
    window.makeKeyAndVisible()
  }

  func scene(_ scene: UIScene, openURLContexts contexts: Set<UIOpenURLContext>) {
    guard let link = contexts.first?.url else { return }
    window?.rootViewController?.dismiss(animated: false)
    model.take(link)
  }

  func sceneWillEnterForeground(_ scene: UIScene) {
    model.page?.resume()
  }

  func stateRestorationActivity(for scene: UIScene) -> NSUserActivity? {
    model.state.activity
  }
}
