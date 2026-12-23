import UIKit
import WebKit

/// The page's alert(), confirm() and prompt(). Without these methods WebKit shows nothing and answers "cancelled".
extension ServerPage: WKUIDelegate {
  func webView(
    _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor @Sendable () -> Void
  ) {
    let dialog = dialog(message, from: frame)
    dialog.addAction(UIAlertAction(title: String(localized: "dialog.ok"), style: .default) { _ in completionHandler() })
    show(dialog, otherwise: completionHandler)
  }

  func webView(
    _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor @Sendable (Bool) -> Void
  ) {
    let dialog = dialog(message, from: frame)
    dialog.addAction(UIAlertAction(title: String(localized: "dialog.cancel"), style: .cancel) { _ in completionHandler(false) })
    dialog.addAction(UIAlertAction(title: String(localized: "dialog.ok"), style: .default) { _ in completionHandler(true) })
    show(dialog) { completionHandler(false) }
  }

  func webView(
    _ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor @Sendable (String?) -> Void
  ) {
    let dialog = dialog(prompt, from: frame)
    dialog.addTextField { $0.text = defaultText }
    let field = dialog.textFields![0]
    dialog.addAction(UIAlertAction(title: String(localized: "dialog.cancel"), style: .cancel) { _ in completionHandler(nil) })
    dialog.addAction(UIAlertAction(title: String(localized: "dialog.ok"), style: .default) { _ in completionHandler(field.text) })
    show(dialog) { completionHandler(nil) }
  }

  /// A page from anywhere but the relay is named in the title.
  private func dialog(_ message: String, from frame: WKFrameInfo) -> UIAlertController {
    let speaker = ServerOrigin(frame.securityOrigin)
    return UIAlertController(title: speaker == origin ? nil : speaker?.text, message: message, preferredStyle: .alert)
  }

  /// WebKit must always get an answer. `otherwise` gives it when nothing can be shown: the page is not on screen, or
  /// UIKit turned the dialog away in the middle of another transition.
  private func show(_ dialog: UIAlertController, otherwise: () -> Void) {
    guard var top = webView.window?.rootViewController else { return otherwise() }
    while let next = top.presentedViewController, !next.isBeingDismissed { top = next }
    top.present(dialog, animated: true)
    if dialog.presentingViewController == nil { otherwise() }
  }
}
