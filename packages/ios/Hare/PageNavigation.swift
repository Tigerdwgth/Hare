import SafariServices
import UIKit
import WebKit

/// Where the main frame may go: Navigation has the rules, everything else opens outside.
extension ServerPage: WKNavigationDelegate {
  func webView(
    _ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
    decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
  ) {
    let url = action.request.url!
    guard let frame = action.targetFrame else {
      openOutside(url)
      return decisionHandler(.cancel)
    }
    guard frame.isMainFrame else { return decisionHandler(.allow) }
    // Until the first document is there, only the server can send the app on.
    let route = Navigation.route(to: url, bound: origin, arriving: phase == .loading)
    decisionHandler(route == .stay ? .allow : .cancel)
    switch route {
    case .stay, .refuse: break
    case .load(let address): webView.load(URLRequest(url: address))
    case .moved(let origin): if model?.follow(self, to: origin) != true { phase = .moved(origin) }
    case .outside: openOutside(url)
    }
  }

  func webView(
    _ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
    decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void
  ) {
    // An entry whose relay is gone answers 502 or 503 in its place.
    if response.isForMainFrame, phase == .loading, let status = (response.response as? HTTPURLResponse)?.statusCode, status >= 400 {
      phase = .failed("HTTP \(status)")
      return decisionHandler(.cancel)
    }
    decisionHandler(response.canShowMIMEType ? .allow : .cancel)
  }

  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    committed()
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
    fail(error)
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
    fail(error)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    webProcessDied()
  }

  private func fail(_ error: any Error) {
    if error.isAboutAStoppedLoad { return }
    phase = .failed(error.isAboutTheCertificate ? String(localized: "certificate.untrusted") : error.localizedDescription)
  }

  /// `window.open`; a link to a new window ends in the first method above.
  func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    openOutside(action.request.url!)
    return nil
  }

  private func openOutside(_ url: URL) {
    guard Navigation.opensOutside(url) else { return }
    if ServerOrigin(url) == nil {
      UIApplication.shared.open(url)
    } else {
      webView.window?.topController?.present(SFSafariViewController(url: url), animated: true)
    }
  }
}

extension Error {
  /// A newer navigation replaced this one (-999), or the app itself said no (WebKit's "frame load interrupted").
  var isAboutAStoppedLoad: Bool {
    let error = self as NSError
    return (error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled) || (error.domain == "WebKitErrorDomain" && error.code == 102)
  }

  /// Plain http on an https address is another error, NSURLErrorSecureConnectionFailed.
  var isAboutTheCertificate: Bool {
    let error = self as NSError
    return error.domain == NSURLErrorDomain && [
      NSURLErrorServerCertificateHasBadDate, NSURLErrorServerCertificateUntrusted,
      NSURLErrorServerCertificateHasUnknownRoot, NSURLErrorServerCertificateNotYetValid,
    ].contains(error.code)
  }
}

extension UIWindow {
  /// The one that can present something now.
  var topController: UIViewController? {
    var top = rootViewController
    while let next = top?.presentedViewController, !next.isBeingDismissed { top = next }
    return top
  }
}
