import UIKit
import WebKit

/// The page's alert(), confirm() and prompt(). Without these methods WebKit shows nothing and answers "cancelled".
extension ServerPage: WKUIDelegate {
  func webView(
    _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor @Sendable () -> Void
  ) {
    let answer = Answer(otherwise: ()) { completionHandler() }
    let dialog = dialog(message, from: frame)
    dialog.addAction(UIAlertAction(title: String(localized: "dialog.ok"), style: .default) { _ in answer.give(()) })
    show(dialog)
  }

  func webView(
    _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor @Sendable (Bool) -> Void
  ) {
    let answer = Answer(otherwise: false, completionHandler)
    let dialog = dialog(message, from: frame)
    dialog.addAction(UIAlertAction(title: String(localized: "dialog.cancel"), style: .cancel) { _ in answer.give(false) })
    dialog.addAction(UIAlertAction(title: String(localized: "dialog.ok"), style: .default) { _ in answer.give(true) })
    show(dialog)
  }

  func webView(
    _ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor @Sendable (String?) -> Void
  ) {
    let answer = Answer(otherwise: nil, completionHandler)
    let dialog = dialog(prompt, from: frame)
    dialog.addTextField { $0.text = defaultText }
    let field = dialog.textFields![0]
    dialog.addAction(UIAlertAction(title: String(localized: "dialog.cancel"), style: .cancel) { _ in answer.give(nil) })
    dialog.addAction(UIAlertAction(title: String(localized: "dialog.ok"), style: .default) { _ in answer.give(field.text) })
    show(dialog)
  }

  /// A page from anywhere but the relay is named in the title.
  private func dialog(_ message: String, from frame: WKFrameInfo) -> UIAlertController {
    let speaker = ServerOrigin(frame.securityOrigin)
    return UIAlertController(title: speaker == origin ? nil : speaker?.text, message: message, preferredStyle: .alert)
  }

  /// Nothing is shown while the page is not on screen, or when UIKit is in the middle of another transition.
  private func show(_ dialog: UIAlertController) {
    webView.window?.topController?.present(dialog, animated: true)
  }
}

/// What WebKit waits for after a question of the page. It ends the app when the answer never comes, and also when it comes
/// twice. The buttons of a dialog hold this, so it goes away with the dialog: when no button was tapped, because a link
/// from another app took the dialog away or it was never shown, `otherwise` is the answer.
@MainActor
final class Answer<Value: Sendable> {
  private var reply: (@MainActor @Sendable (Value) -> Void)?
  private let otherwise: Value

  init(otherwise: Value, _ reply: @escaping @MainActor @Sendable (Value) -> Void) {
    self.otherwise = otherwise
    self.reply = reply
  }

  func give(_ value: Value) {
    reply?(value)
    reply = nil
  }

  deinit {
    guard let reply else { return }
    // UIKit lets go of its dialogs on the main thread.
    MainActor.assumeIsolated { [otherwise] in reply(otherwise) }
  }
}
