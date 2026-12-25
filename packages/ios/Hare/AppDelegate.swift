import SafariServices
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
    ShareGroup.listen()
    NotificationCenter.default.addObserver(self, selector: #selector(shareArrived), name: ShareGroup.arrived, object: nil)
    if let link = options.urlContexts.first?.url { model.take(link) }
    window.rootViewController = UIHostingController(rootView: RootView(model: model) { [weak window] in window?.overrideUserInterfaceStyle = $0 })
    window.makeKeyAndVisible()
  }

  func scene(_ scene: UIScene, openURLContexts contexts: Set<UIOpenURLContext>) {
    if let link = contexts.first?.url { open(link) }
  }

  /// The form that the link fills in is under whatever the page or the user has opened meanwhile.
  func open(_ link: URL) {
    window?.rootViewController?.dismiss(animated: false)
    model.take(link)
  }

  func sceneWillEnterForeground(_ scene: UIScene) {
    // A share is about the page, so the web view for other sites goes.
    if model.resume(), window?.rootViewController?.presentedViewController is SFSafariViewController {
      window?.rootViewController?.dismiss(animated: false)
    }
  }

  @objc private func shareArrived() {
    model.page?.offerShares()
  }

  func stateRestorationActivity(for scene: UIScene) -> NSUserActivity? {
    model.state.activity
  }
}
